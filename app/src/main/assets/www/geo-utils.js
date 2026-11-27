// Pure geometry helpers shared by the WebView app and Node-based tests.
// No DOM/Leaflet dependency — works as window.RouteGeo in the browser and
// via require() in Node (see tests/geo-utils.test.js).
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = factory();
    } else {
        root.RouteGeo = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {

    const EARTH_RADIUS_M = 6371000;

    function toRad(deg) { return deg * Math.PI / 180; }
    function toDeg(rad) { return rad * 180 / Math.PI; }

    // Haversine distance in meters between two [lon, lat] points.
    function distanceMeters(lon1, lat1, lon2, lat2) {
        const dLat = toRad(lat2 - lat1);
        const dLon = toRad(lon2 - lon1);
        const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
        return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    // Initial bearing in degrees [0, 360) from point1 to point2.
    function bearingDeg(lon1, lat1, lon2, lat2) {
        const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
        const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
            Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
        const brng = Math.atan2(y, x);
        return (toDeg(brng) + 360) % 360;
    }

    /**
     * Generates via points for a forced loop circuit.
     *
     * Geometry:
     *   Cel – at half the total distance from Start in direction angleDeg
     *   P1  – offset to the right of Start–Cel
     *   P2  – offset to the left of Start–Cel
     *
     * The route Start → P1 → Cel → P2 → Start has four segments in four
     * distinctly different directions, making road duplication impossible.
     *
     * Supports:
     * - Randomized width (offsetRatio / widthScale)
     * - Asymmetry between left and right sides
     * - Clockwise vs Counter-clockwise directions
     * - Triangle (3-point) or Diamond (4-point) shapes
     *
     * @param {number} startLat
     * @param {number} startLng
     * @param {number} angleDeg – compass direction in degrees (0 = North)
     * @param {number} totalDistanceMeters – desired total loop distance
     * @param {number|Object} optionsOrRatio – offsetRatio number or options object
     * @returns {{ cel: {lat,lng}, p1: {lat,lng}, p2: {lat,lng}, waypoints: Array<{lat,lng}> }}
     */
    function calculateViaPoints(startLat, startLng, angleDeg, totalDistanceMeters, optionsOrRatio) {
        let options = {};
        if (typeof optionsOrRatio === 'number') {
            options = { offsetRatio: optionsOrRatio };
        } else if (optionsOrRatio && typeof optionsOrRatio === 'object') {
            options = optionsOrRatio;
        }

        const latRad = toRad(startLat);
        const cosLat = Math.cos(latRad);
        const clockwise = options.clockwise !== false;
        const shape = options.shape || 'diamond';
        const distanceScale = typeof options.distanceScale === 'number' ? options.distanceScale : 1.0;
        const effectiveDistance = totalDistanceMeters * distanceScale;

        if (shape === 'triangle') {
            const sideLen = effectiveDistance / 3;
            const r = sideLen / 1.732; // sideLen / sqrt(3)
            const a1Deg = angleDeg - 35 + (options.jitter1 || 0);
            const a2Deg = angleDeg + 35 + (options.jitter2 || 0);
            const r1 = r * (1 + (options.asymmetry || 0));
            const r2 = r * (1 - (options.asymmetry || 0));

            const a1 = toRad(a1Deg);
            const a2 = toRad(a2Deg);

            const p1 = {
                lat: startLat + (r1 / 111320) * Math.cos(a1),
                lng: startLng + (r1 / (111320 * cosLat)) * Math.sin(a1)
            };
            const p2 = {
                lat: startLat + (r2 / 111320) * Math.cos(a2),
                lng: startLng + (r2 / (111320 * cosLat)) * Math.sin(a2)
            };

            const wp1 = clockwise ? p1 : p2;
            const wp2 = clockwise ? p2 : p1;
            return {
                p1: wp1,
                cel: wp2,
                p2: wp2,
                waypoints: [wp1, wp2]
            };
        }

        // Default: diamond / quad loop with 4 sides
        const sideLen = effectiveDistance / 4;
        const angleRad = toRad(angleDeg);

        // sx, sy is along the main direction
        const sx = (sideLen / 111320) * Math.cos(angleRad);
        const sy = (sideLen / (111320 * cosLat)) * Math.sin(angleRad);

        // px, py is perpendicular to main direction
        // Default scale is 1.0 (exact square)
        const widthScale = typeof options.widthScale === 'number' ? options.widthScale : 1.0;
        const asym = typeof options.asymmetry === 'number' ? options.asymmetry : 0;
        const scale1 = widthScale * (1 + asym);
        const scale2 = widthScale * (1 - asym);

        const px1 = -(sideLen * scale1 / 111320) * Math.sin(angleRad);
        const py1 = (sideLen * scale1 / (111320 * cosLat)) * Math.cos(angleRad);

        const px2 = -(sideLen * scale2 / 111320) * Math.sin(angleRad);
        const py2 = (sideLen * scale2 / (111320 * cosLat)) * Math.cos(angleRad);

        const rightPoint = { lat: startLat + sx, lng: startLng + sy };
        const apexPoint  = { lat: startLat + sx + px1, lng: startLng + sy + py1 };
        const leftPoint  = { lat: startLat + px2, lng: startLng + py2 };

        const p1  = clockwise ? rightPoint : leftPoint;
        const cel = apexPoint;
        const p2  = clockwise ? leftPoint : rightPoint;

        return {
            p1,
            cel,
            p2,
            waypoints: [p1, cel, p2]
        };
    }

    /**
     * Removes backtracking branches from a route by detecting when a point
     * appears twice (within proximityMeters) with a detour between them.
     *
     * Example:  a b c c1 c2 c3 c2 c1 d
     *                       |--detour--|
     *           Result: a b c c1 d
     *
     * @param {Array} coordinates – [[lon,lat,ele], …]
     * @param {number} proximityMeters – max distance for a "duplicate" (default 25)
     * @param {number} minDetourPoints – min points in detour to consider cutting (default 4)
     * @returns {Array} trimmed coordinates
     */
    function trimDuplicates(coordinates, proximityMeters = 40, minDetourPoints = 2) {
        if (!coordinates || coordinates.length < minDetourPoints * 2) return coordinates;
        const result = [...coordinates];
        let i = 0;
        while (i < result.length) {
            let found = false;
            for (let j = i + minDetourPoints; j < result.length; j++) {
                const dist = distanceMeters(
                    result[i][0], result[i][1],
                    result[j][0], result[j][1]
                );
                
                if (dist <= proximityMeters) {
                    // Calculate path distance of the proposed cut (detour)
                    let detourDist = 0;
                    for (let k = i; k < j; k++) {
                        detourDist += distanceMeters(result[k][0], result[k][1], result[k+1][0], result[k+1][1]);
                    }
                    
                    // Calculate the total distance of the current route
                    let currentTotalDist = 0;
                    for (let k = 0; k < result.length - 1; k++) {
                        currentTotalDist += distanceMeters(result[k][0], result[k][1], result[k+1][0], result[k+1][1]);
                    }
                    
                    // If the detour is more than 30% of the total route length,
                    // it is likely the main loop itself (or a huge chunk of it) touching the start path,
                    // rather than a simple backtracking "spike". We must preserve it!
                    if (detourDist > currentTotalDist * 0.30) {
                        continue;
                    }
                    
                    result.splice(i + 1, j - i);
                    found = true;
                    break;
                }
            }
            if (!found) i++;
        }
        return result;
    }

    // Samples waypoints exactly every `spacingMeters` along a polyline by interpolating.
    // Skips placing points within `skipEndsMeters` from the absolute start and end of the polyline,
    // so we don't block the very intersections we are trying to route from/to.
    function buildNogoPoints(coordinates, spacingMeters = 40, skipEndsMeters = 150) {
        if (!coordinates || coordinates.length < 2) return [];
        
        // Calculate lengths of all segments and total length
        let totalLength = 0;
        const segmentLengths = [];
        for (let i = 0; i < coordinates.length - 1; i++) {
            const dist = distanceMeters(
                coordinates[i][0], coordinates[i][1],
                coordinates[i+1][0], coordinates[i+1][1]
            );
            totalLength += dist;
            segmentLengths.push(dist);
        }

        const nogoPoints = [];
        let currentPos = 0; // Distance along the entire polyline
        let nextTarget = spacingMeters; // The target distance for the next nogo point

        for (let i = 0; i < coordinates.length - 1; i++) {
            const segLen = segmentLengths[i];
            
            // While the next target distance falls within the current segment
            while (nextTarget <= currentPos + segLen) {
                // Check if it's outside the skip zones at the very beginning and end
                if (nextTarget >= skipEndsMeters && nextTarget <= totalLength - skipEndsMeters) {
                    // Interpolate coordinate between point i and i+1
                    const ratio = segLen === 0 ? 0 : (nextTarget - currentPos) / segLen;
                    const lon = coordinates[i][0] + ratio * (coordinates[i+1][0] - coordinates[i][0]);
                    const lat = coordinates[i][1] + ratio * (coordinates[i+1][1] - coordinates[i][1]);
                    nogoPoints.push(`${lon.toFixed(6)},${lat.toFixed(6)}`);
                }
                nextTarget += spacingMeters;
            }
            currentPos += segLen;
        }

        return nogoPoints;
    }

    // Stitches GeoJSON LineString "leg" results into one continuous FeatureCollection,
    // dropping the duplicated joint point between consecutive legs.
    function mergeRouteSegments(segments) {
        const coordinates = [];
        segments.forEach((segment, segmentIndex) => {
            const segmentCoordinates = segment.features[0].geometry.coordinates;
            coordinates.push(...(segmentIndex === 0 ? segmentCoordinates : segmentCoordinates.slice(1)));
        });

        return {
            type: 'FeatureCollection',
            features: [{
                type: 'Feature',
                properties: {},
                geometry: { type: 'LineString', coordinates }
            }]
        };
    }

    // Reduces a coordinate list to at most `maxPoints` (evenly spaced) so the
    // O(n^2) overlap scan below stays fast on long routes.
    function decimateCoordinates(coordinates, maxPoints) {
        if (coordinates.length <= maxPoints) return coordinates;
        const step = coordinates.length / maxPoints;
        const out = [];
        for (let i = 0; i < maxPoints; i++) {
            out.push(coordinates[Math.floor(i * step)]);
        }
        out.push(coordinates[coordinates.length - 1]);
        return out;
    }

    /**
     * Detects whether a route polyline backtracks over itself: two segments far
     * apart in the path sequence running physically on top of each other (same
     * or opposite direction). Used to reject loop candidates that "duplicate"
     * a road instead of forming a real circuit.
     *
     * Returns { hasOverlap, overlapMeters, overlapRatio, overlaps: [{i, j, distanceMeters}] }
     */
    function findRouteOverlap(coordinates, options = {}) {
        const proximityMeters = options.proximityMeters ?? 18;
        const parallelToleranceDeg = options.parallelToleranceDeg ?? 20;
        const overlapRatioThreshold = options.overlapRatioThreshold ?? 0.08;
        const maxPointsForScan = options.maxPointsForScan ?? 200;
        const skipEndsMeters = options.skipEndsMeters ?? 0;

        const sample = decimateCoordinates(coordinates, maxPointsForScan);
        const minIndexGap = options.minIndexGap ?? Math.max(8, Math.floor(sample.length * 0.08));

        if (!sample || sample.length < minIndexGap * 2) {
            return { hasOverlap: false, overlapMeters: 0, overlapRatio: 0, overlaps: [] };
        }

        const segments = [];
        let totalLength = 0;
        let cum = 0;
        for (let i = 0; i < sample.length - 1; i++) {
            const [lon1, lat1] = sample[i];
            const [lon2, lat2] = sample[i + 1];
            const length = distanceMeters(lon1, lat1, lon2, lat2);
            segments.push({
                index: i,
                midLon: (lon1 + lon2) / 2,
                midLat: (lat1 + lat2) / 2,
                bearing: bearingDeg(lon1, lat1, lon2, lat2),
                length,
                cumDist: cum + length / 2
            });
            cum += length;
        }
        totalLength = cum;

        const overlaps = [];
        const overlappingIndices = new Set();
        const maxDLat = proximityMeters / 111000;

        for (let i = 0; i < segments.length; i++) {
            const segA = segments[i];
            const cosLat = Math.cos(segA.midLat * Math.PI / 180);
            const maxDLon = maxDLat / Math.max(0.1, Math.abs(cosLat));

            for (let j = i + minIndexGap; j < segments.length; j++) {
                const segB = segments[j];

                // Skip common start/finish access road (lollipop stem) in loop mode
                if (skipEndsMeters > 0) {
                    const isNearStart = segA.cumDist < skipEndsMeters;
                    const isNearEnd = (totalLength - segB.cumDist) < skipEndsMeters;
                    if (isNearStart && isNearEnd) continue;
                }

                // Fast bounding-box check in degrees before expensive Haversine
                if (Math.abs(segA.midLat - segB.midLat) > maxDLat) continue;
                if (Math.abs(segA.midLon - segB.midLon) > maxDLon) continue;

                const dist = distanceMeters(segA.midLon, segA.midLat, segB.midLon, segB.midLat);
                if (dist > proximityMeters) continue;

                // The same road can be re-traversed forwards (parallel) or
                // backwards (anti-parallel) — both count as a duplicate.
                const bearingDiff = Math.abs(segA.bearing - segB.bearing) % 360;
                const angleDiff = Math.min(bearingDiff, 360 - bearingDiff);
                const isParallel = angleDiff <= parallelToleranceDeg || Math.abs(angleDiff - 180) <= parallelToleranceDeg;

                if (isParallel) {
                    overlaps.push({ i: segA.index, j: segB.index, distanceMeters: dist });
                    overlappingIndices.add(segA.index);
                    overlappingIndices.add(segB.index);
                }
            }
        }

        let overlapMeters = 0;
        for (const idx of overlappingIndices) {
            overlapMeters += segments[idx].length;
        }
        // Each overlapped physical meter is traversed by two segments (outbound & inbound)
        overlapMeters = overlapMeters / 2;

        const overlapRatio = totalLength > 0 ? overlapMeters / totalLength : 0;

        return {
            hasOverlap: overlapRatio >= overlapRatioThreshold,
            overlapMeters: Math.round(overlapMeters),
            overlapRatio,
            overlaps
        };
    }

    /**
     * Literal point-by-point duplicate check: for every point, looks for another
     * point that is physically close (proximityMeters) but far away along the
     * path (minPathGapMeters of travel between them). Consecutive matches are
     * grouped into "runs" — a run means a real stretch of road was traversed
     * twice, as opposed to a single coincidental crossing (e.g. an underpass),
     * which is intentionally ignored via minRunLength.
     *
     * Returns { hasDuplicates, runs: [{start, end, length}], totalDuplicatedPoints }
     */
    function findDuplicatePoints(coordinates, options = {}) {
        const proximityMeters = options.proximityMeters ?? 25;
        const minPathGapMeters = options.minPathGapMeters ?? 300;
        const minRunLength = options.minRunLength ?? 3;
        const maxPointsForScan = options.maxPointsForScan ?? 400;

        const sample = decimateCoordinates(coordinates, maxPointsForScan);
        if (sample.length < minRunLength * 2) {
            return { hasDuplicates: false, runs: [], totalDuplicatedPoints: 0 };
        }

        const cumulative = [0];
        for (let i = 1; i < sample.length; i++) {
            cumulative.push(cumulative[i - 1] + distanceMeters(
                sample[i - 1][0], sample[i - 1][1], sample[i][0], sample[i][1]
            ));
        }

        const matchOf = new Array(sample.length).fill(-1);
        for (let i = 0; i < sample.length; i++) {
            for (let j = i + 1; j < sample.length; j++) {
                if (cumulative[j] - cumulative[i] < minPathGapMeters) continue;
                const dist = distanceMeters(sample[i][0], sample[i][1], sample[j][0], sample[j][1]);
                if (dist <= proximityMeters) {
                    matchOf[i] = j;
                    break; // nearest-in-index match beyond the gap is enough
                }
            }
        }

        const runs = [];
        let runStart = -1;
        for (let i = 0; i <= sample.length; i++) {
            const matched = i < sample.length && matchOf[i] !== -1;
            if (matched && runStart === -1) runStart = i;
            if (!matched && runStart !== -1) {
                const runLength = i - runStart;
                if (runLength >= minRunLength) {
                    runs.push({ start: runStart, end: i - 1, length: runLength });
                }
                runStart = -1;
            }
        }

        return {
            hasDuplicates: runs.length > 0,
            runs,
            totalDuplicatedPoints: runs.reduce((sum, r) => sum + r.length, 0)
        };
    }

    /**
     * Diagnostic: finds all pairs of points on the route that are physically
     * close (< proximityMeters) but far apart in the sequence (> minIndexGap).
     * Skips the first/last `skipEndsMeters` of the route.
     *
     * Returns array of { indexA, indexB, distanceMeters, pathDistA, pathDistB }
     */
    function findClosePointPairs(coordinates, options = {}) {
        const proximityMeters = options.proximityMeters ?? 5;
        const skipEndsMeters = options.skipEndsMeters ?? 500;
        const minIndexGap = options.minIndexGap ?? 10;

        if (!coordinates || coordinates.length < minIndexGap * 2) return [];

        // Build cumulative distance array
        const cumDist = [0];
        for (let i = 1; i < coordinates.length; i++) {
            cumDist.push(cumDist[i - 1] + distanceMeters(
                coordinates[i - 1][0], coordinates[i - 1][1],
                coordinates[i][0], coordinates[i][1]
            ));
        }
        const totalDist = cumDist[cumDist.length - 1];

        const pairs = [];
        const maxDLat = proximityMeters / 111000;

        for (let i = 0; i < coordinates.length; i++) {
            // Skip points in the start/end zones
            if (cumDist[i] < skipEndsMeters) continue;
            if (cumDist[i] > totalDist - skipEndsMeters) continue;

            const cosLat = Math.cos(coordinates[i][1] * Math.PI / 180);
            const maxDLon = maxDLat / Math.max(0.1, Math.abs(cosLat));

            for (let j = i + minIndexGap; j < coordinates.length; j++) {
                if (cumDist[j] > totalDist - skipEndsMeters) continue;
                if (cumDist[j] < skipEndsMeters) continue;

                if (Math.abs(coordinates[i][1] - coordinates[j][1]) > maxDLat) continue;
                if (Math.abs(coordinates[i][0] - coordinates[j][0]) > maxDLon) continue;

                const dist = distanceMeters(
                    coordinates[i][0], coordinates[i][1],
                    coordinates[j][0], coordinates[j][1]
                );
                if (dist < proximityMeters) {
                    pairs.push({
                        indexA: i,
                        indexB: j,
                        distanceMeters: dist,
                        pathDistA: cumDist[i],
                        pathDistB: cumDist[j]
                    });
                }
            }
        }
        return pairs;
    }

    /**
     * Removes backtracking branches from a route.
     * 
     * Algorithm: walk along the route and for each point, check if any later
     * point (at least minIndexGap apart) is within proximityMeters. If found,
     * splice out the points between them (the "detour/branch"). The first
     * and last `skipEndsMeters` of the route are left untouched.
     *
     * @param {Array} coordinates – [[lon,lat,ele], …]
     * @param {Object} options
     * @param {number} options.proximityMeters – max distance to consider a "match" (default 5)
     * @param {number} options.skipEndsMeters – leave start/end untouched (default 500)
     * @param {number} options.minIndexGap – min points between i and j (default 10)
     * @returns {Array} cleaned coordinates
     */
    function removeBacktracking(coordinates, options = {}) {
        const proximityMeters = options.proximityMeters ?? 5;
        const skipEndsMeters = options.skipEndsMeters ?? 500;
        const minIndexGap = options.minIndexGap ?? 10;
        const maxDLat = proximityMeters / 111000;

        if (!coordinates || coordinates.length < minIndexGap * 2) return coordinates;

        const result = [...coordinates];

        // Recalculate cumulative distances from scratch each pass
        function buildCumDist(coords) {
            const cd = [0];
            for (let k = 1; k < coords.length; k++) {
                cd.push(cd[k - 1] + distanceMeters(
                    coords[k - 1][0], coords[k - 1][1],
                    coords[k][0], coords[k][1]
                ));
            }
            return cd;
        }

        let changed = true;
        while (changed) {
            changed = false;
            const cumDist = buildCumDist(result);
            const totalDist = cumDist[cumDist.length - 1];

            for (let i = 0; i < result.length - minIndexGap; i++) {
                // Skip points in start zone
                if (cumDist[i] < skipEndsMeters) continue;
                // Skip points in end zone
                if (cumDist[i] > totalDist - skipEndsMeters) continue;

                const cosLat = Math.cos(result[i][1] * Math.PI / 180);
                const maxDLon = maxDLat / Math.max(0.1, Math.abs(cosLat));

                // Search for a matching close point further in the sequence
                let bestJ = -1;
                let bestDist = Infinity;

                for (let j = i + minIndexGap; j < result.length; j++) {
                    // j must also be outside end zone
                    if (cumDist[j] > totalDist - skipEndsMeters) break;

                    if (Math.abs(result[i][1] - result[j][1]) > maxDLat) continue;
                    if (Math.abs(result[i][0] - result[j][0]) > maxDLon) continue;

                    const dist = distanceMeters(
                        result[i][0], result[i][1],
                        result[j][0], result[j][1]
                    );
                    if (dist < proximityMeters && dist < bestDist) {
                        // Calculate detour distance along the path
                        const detourDist = cumDist[j] - cumDist[i];
                        // If the detour is more than 20% of the total route,
                        // it is the main loop itself, not a backtracking spike.
                        if (detourDist > totalDist * 0.20) {
                            continue;
                        }

                        bestJ = j;
                        bestDist = dist;
                        // Don't break — find the FURTHEST matching j
                        // to remove the largest backtracking section
                    }
                }

                if (bestJ !== -1) {
                    // Splice out the detour: keep point i, remove i+1..bestJ-1, keep bestJ
                    result.splice(i + 1, bestJ - i - 1);
                    changed = true;
                    break; // restart scan with fresh cumulative distances
                }
            }
        }

        return result;
    }

    /**
     * Generates a lateral detour via-point offset perpendicularly from the
     * straight line between Start and End. Used in A→B mode to force genuinely
     * different corridors (different distances and elevation profiles) instead
     * of relying solely on BRouter's 0..3 alternative indices.
     *
     * @param {number} startLat
     * @param {number} startLng
     * @param {number} endLat
     * @param {number} endLng
     * @param {Object} options
     * @param {number} options.alongRatio – position along A→B (0..1, default 0.5)
     * @param {number} options.lateralRatio – signed perpendicular offset fraction (e.g. -0.25 or +0.25)
     * @param {number} options.minOffsetMeters – minimum perpendicular offset in meters (default 350)
     * @returns {{ lat: number, lng: number }}
     */
    function calculateDetourViaPoint(startLat, startLng, endLat, endLng, options = {}) {
        const alongRatio = typeof options.alongRatio === 'number' ? options.alongRatio : 0.5;
        const lateralRatio = typeof options.lateralRatio === 'number' ? options.lateralRatio : 0.20;
        const minOffsetMeters = typeof options.minOffsetMeters === 'number' ? options.minOffsetMeters : 350;

        const baseLat = startLat + (endLat - startLat) * alongRatio;
        const baseLng = startLng + (endLng - startLng) * alongRatio;
        const cosLat = Math.max(0.1, Math.cos(toRad(baseLat)));

        // Convert A→B vector into local meters (north = dY, east = dX)
        const dY = (endLat - startLat) * 111320;
        const dX = (endLng - startLng) * 111320 * cosLat;
        const straightDist = Math.hypot(dX, dY);

        if (straightDist < 1) {
            return { lat: baseLat, lng: baseLng };
        }

        // Unit perpendicular vector (to the right of A→B: east = dY/dist, north = -dX/dist)
        const sign = lateralRatio >= 0 ? 1 : -1;
        const offsetMeters = Math.max(Math.abs(lateralRatio) * straightDist, minOffsetMeters) * sign;

        const perpNorthMeters = (-dX / straightDist) * offsetMeters;
        const perpEastMeters = (dY / straightDist) * offsetMeters;

        return {
            lat: baseLat + perpNorthMeters / 111320,
            lng: baseLng + perpEastMeters / (111320 * cosLat)
        };
    }

    /**
     * Computes symmetric spatial similarity in [0, 1] between two route
     * coordinate arrays ([[lon, lat, ...], ...]). Direction-agnostic so a loop
     * ridden clockwise and counter-clockwise over the same roads scores ~1.0.
     *
     * @param {Array} coordsA
     * @param {Array} coordsB
     * @param {Object} options
     * @param {number} options.proximityMeters – max distance to count a point as shared (default 60)
     * @param {number} options.maxSamplePoints – sample cap per route for speed (default 70)
     * @returns {number} similarity in [0, 1]
     */
    function computeRouteSimilarity(coordsA, coordsB, options = {}) {
        if (!coordsA || !coordsB || coordsA.length < 2 || coordsB.length < 2) return 0;

        const proximityMeters = options.proximityMeters ?? 60;
        const maxSamplePoints = options.maxSamplePoints ?? 70;
        const maxDLat = proximityMeters / 111000;

        const sampleA = decimateCoordinates(coordsA, maxSamplePoints);
        const sampleB = decimateCoordinates(coordsB, maxSamplePoints);

        function matchedFraction(fromPts, toPts) {
            let matched = 0;
            for (let i = 0; i < fromPts.length; i++) {
                const [lon1, lat1] = fromPts[i];
                const cosLat = Math.max(0.1, Math.abs(Math.cos(toRad(lat1))));
                const maxDLon = maxDLat / cosLat;

                for (let j = 0; j < toPts.length; j++) {
                    const [lon2, lat2] = toPts[j];
                    if (Math.abs(lat1 - lat2) > maxDLat) continue;
                    if (Math.abs(lon1 - lon2) > maxDLon) continue;
                    if (distanceMeters(lon1, lat1, lon2, lat2) <= proximityMeters) {
                        matched++;
                        break;
                    }
                }
            }
            return matched / fromPts.length;
        }

        const fracAB = matchedFraction(sampleA, sampleB);
        const fracBA = matchedFraction(sampleB, sampleA);
        return (fracAB + fracBA) / 2;
    }

    /**
     * Checks whether a route candidate duplicates any route already in `existingList`.
     * Accepts objects with `{ coordinates, distanceMeters, elevationGain }` or
     * `{ metrics: { coordinates, distanceMeters, elevationGain } }`.
     *
     * @param {Object} candidate
     * @param {Array} existingList
     * @param {Object} options
     * @param {number} options.similarityThreshold – spatial similarity cutoff (default 0.80)
     * @param {number} options.proximityMeters – passed to computeRouteSimilarity (default 60)
     * @returns {boolean}
     */
    function isDuplicateRoute(candidate, existingList, options = {}) {
        if (!candidate || !existingList || existingList.length === 0) return false;
        const similarityThreshold = options.similarityThreshold ?? 0.80;
        const proximityMeters = options.proximityMeters ?? 60;

        const mA = candidate.metrics || candidate;
        const coordsA = mA.coordinates;
        if (!coordsA || coordsA.length < 2) return false;

        for (let i = 0; i < existingList.length; i++) {
            const mB = existingList[i].metrics || existingList[i];
            const coordsB = mB.coordinates;
            if (!coordsB || coordsB.length < 2) continue;

            // Fast exact/near-identical metric + spatial check
            const sim = computeRouteSimilarity(coordsA, coordsB, { proximityMeters });
            if (sim >= similarityThreshold) return true;

            // Also reject if distance AND elevation gain are practically identical
            // while sharing more than half of the corridor
            if (typeof mA.distanceMeters === 'number' && typeof mB.distanceMeters === 'number' &&
                typeof mA.elevationGain === 'number' && typeof mB.elevationGain === 'number') {
                const sameDist = Math.abs(mA.distanceMeters - mB.distanceMeters) <= 50;
                const sameElev = Math.abs(mA.elevationGain - mB.elevationGain) <= 2;
                if (sameDist && sameElev && sim >= 0.55) return true;
            }
        }
        return false;
    }

    return {
        distanceMeters,
        bearingDeg,
        calculateViaPoints,
        calculateDetourViaPoint,
        trimDuplicates,
        buildNogoPoints,
        mergeRouteSegments,
        decimateCoordinates,
        findRouteOverlap,
        findDuplicatePoints,
        findClosePointPairs,
        removeBacktracking,
        computeRouteSimilarity,
        isDuplicateRoute
    };
});