[CmdletBinding()]
param(
    [ValidateSet("Android", "Windows", "Web")]
    [string]$Mode = ""
)

$PROJECT_ROOT = $PSScriptRoot
Set-Location $PROJECT_ROOT

function Show-Header {
    Clear-Host
    Write-Host "==========================================" -ForegroundColor Green
    Write-Host "       Leniwiec - Launcher (Win11)        " -ForegroundColor Green
    Write-Host "==========================================" -ForegroundColor Green
    Write-Host ""
}

function Find-AndroidSdk {
    $sdkPath = $null

    # 1. Sprawdź local.properties
    $localProps = Join-Path $PROJECT_ROOT "local.properties"
    if (Test-Path $localProps) {
        $line = Get-Content $localProps | Where-Object { $_ -match "^sdk\.dir\s*=\s*(.*)" }
        if ($line) {
            $parsed = ($Matches[1] -replace '\\\\', '\' -replace '\\:', ':').Trim()
            if (Test-Path $parsed) { $sdkPath = $parsed }
        }
    }

    # 2. Sprawdź zmienne środowiskowe
    if (-not $sdkPath -and $env:ANDROID_HOME -and (Test-Path $env:ANDROID_HOME)) {
        $sdkPath = $env:ANDROID_HOME
    }
    if (-not $sdkPath -and $env:ANDROID_SDK_ROOT -and (Test-Path $env:ANDROID_SDK_ROOT)) {
        $sdkPath = $env:ANDROID_SDK_ROOT
    }

    # 3. Sprawdź domyślny katalog użytkownika Windows
    if (-not $sdkPath) {
        $userSdk = Join-Path $env:LOCALAPPDATA "Android\Sdk"
        if (Test-Path $userSdk) { $sdkPath = $userSdk }
    }

    return $sdkPath
}

function Start-WindowsApp {
    $wwwDir = Join-Path $PROJECT_ROOT "app\src\main\assets\www"
    if (-not (Test-Path $wwwDir)) {
        Write-Error "Nie znaleziono katalogu zasobów webowych: $wwwDir"
        return
    }

    # Znajdź wolny port
    $port = 8085
    while ($true) {
        $isOpen = $false
        try {
            $tcp = New-Object System.Net.Sockets.TcpClient
            $tcp.Connect("127.0.0.1", $port)
            $tcp.Close()
            $isOpen = $true
        } catch {
            $isOpen = $false
        }
        if (-not $isOpen) { break }
        $port++
    }

    $url = "http://localhost:$port/index.html"
    Write-Host "Uruchamianie Leniwca na Windows 11..." -ForegroundColor Cyan
    Write-Host "Lokalny adres: $url" -ForegroundColor DarkGray

    # Wykryj przeglądarkę z trybem aplikacji (Edge lub Chrome)
    $appBrowser = $null
    $edgePaths = @(
        "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
        "${env:ProgramFiles}\Microsoft\Edge\Application\msedge.exe"
    )
    foreach ($p in $edgePaths) {
        if (Test-Path $p) { $appBrowser = $p; break }
    }

    if (-not $appBrowser) {
        $chromePaths = @(
            "C:\Program Files\Google\Chrome\Application\chrome.exe",
            "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
        )
        foreach ($p in $chromePaths) {
            if (Test-Path $p) { $appBrowser = $p; break }
        }
    }

    # Uruchom serwer HTTP
    $hasPython = (Get-Command python -ErrorAction SilentlyContinue) -ne $null
    $serverProcess = $null

    if ($hasPython) {
        Write-Host "Serwer HTTP: Python 3 ($port)" -ForegroundColor DarkGray
        $serverProcess = Start-Process -FilePath "python" -ArgumentList "-m", "http.server", "$port", "--directory", "`"$wwwDir`"" -PassThru -NoNewWindow
    }

    Start-Sleep -Milliseconds 800

    # Otwórz okno aplikacji
    if ($appBrowser) {
        Write-Host "Otwieranie okna aplikacji w trybie desktop..." -ForegroundColor Green
        Start-Process -FilePath $appBrowser -ArgumentList "--app=$url", "--window-size=440,880"
    } else {
        Write-Host "Otwieranie w domyślnej przeglądarce..." -ForegroundColor Green
        Start-Process $url
    }

    Write-Host ""
    Write-Host "==========================================" -ForegroundColor Green
    Write-Host "  Sukces! Leniwiec działa na Windows 11!  " -ForegroundColor Green
    Write-Host "==========================================" -ForegroundColor Green
    Write-Host "Wskazówka: Naciśnij Ctrl+C, aby zatrzymać serwer." -ForegroundColor Yellow

    if ($serverProcess) {
        try {
            Wait-Process -Id $serverProcess.Id
        } finally {
            if (-not $serverProcess.HasExited) {
                Stop-Process -Id $serverProcess.Id -Force -ErrorAction SilentlyContinue
            }
        }
    } else {
        # Fallback: wbudowany HttpListener w PowerShellu
        $listener = New-Object System.Net.HttpListener
        $listener.Prefixes.Add("http://localhost:$port/")
        $listener.Start()
        try {
            while ($listener.IsListening) {
                $context = $listener.GetContext()
                $reqPath = $context.Request.Url.LocalPath
                if ($reqPath -eq "/" -or [string]::IsNullOrEmpty($reqPath)) { $reqPath = "/index.html" }
                $filePath = Join-Path $wwwDir ($reqPath.TrimStart('/').Replace('/', '\'))

                if (Test-Path $filePath -PathType Leaf) {
                    $ext = [System.IO.Path]::GetExtension($filePath).ToLower()
                    $contentType = switch ($ext) {
                        ".html" { "text/html; charset=utf-8" }
                        ".css"  { "text/css; charset=utf-8" }
                        ".js"   { "application/javascript; charset=utf-8" }
                        ".png"  { "image/png" }
                        ".jpg"  { "image/jpeg" }
                        ".svg"  { "image/svg+xml" }
                        ".json" { "application/json" }
                        default { "application/octet-stream" }
                    }
                    $bytes = [System.IO.File]::ReadAllBytes($filePath)
                    $context.Response.Headers.Add("Cache-Control", "no-store")
                    $context.Response.ContentType = $contentType
                    $context.Response.ContentLength64 = $bytes.Length
                    $context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
                } else {
                    $context.Response.StatusCode = 404
                }
                $context.Response.Close()
            }
        } finally {
            $listener.Stop()
            $listener.Close()
        }
    }
}

function Start-AndroidApp {
    $SDK_PATH = Find-AndroidSdk
    if (-not $SDK_PATH) {
        Write-Error "Nie znaleziono Android SDK! Upewnij się, że Android SDK jest zainstalowane (np. w $env:LOCALAPPDATA\Android\Sdk)."
        return
    }

    $ADB = Join-Path $SDK_PATH "platform-tools\adb.exe"
    $EMULATOR = Join-Path $SDK_PATH "emulator\emulator.exe"

    if (-not (Test-Path $ADB)) {
        Write-Error "Nie znaleziono pliku adb.exe w: $ADB"
        return
    }

    Write-Host "Android SDK: $SDK_PATH" -ForegroundColor DarkGray

    # Sprawdź podłączone urządzenia
    $device_list = & $ADB devices
    $devices = @()
    foreach ($line in $device_list) {
        if ($line -match "^([^\s]+)\s+device$") {
            $devices += $Matches[1]
        }
    }

    $target_device = $null

    if ($devices.Count -eq 0) {
        if (-not (Test-Path $EMULATOR)) {
            Write-Error "Brak podłączonych urządzeń i brak emulatora w: $EMULATOR"
            return
        }

        # Pobierz listę dostępnych AVD
        $availableAvds = & $EMULATOR -list-avds
        if (-not $availableAvds -or $availableAvds.Count -eq 0) {
            Write-Error "Brak skonfigurowanych emulatorów AVD. Utwórz emulator w Android Studio lub podłącz telefon przez USB."
            return
        }

        $chosenAvd = $availableAvds[0]
        Write-Host "Brak podłączonych urządzeń. Uruchamianie emulatora: $chosenAvd..." -ForegroundColor Cyan
        Start-Process -FilePath $EMULATOR -ArgumentList "-avd", $chosenAvd, "-no-snapshot"

        Write-Host "Oczekiwanie na uruchomienie systemu Android..." -ForegroundColor DarkGray
        & $ADB wait-for-device

        while ($true) {
            $boot = & $ADB shell getprop sys.boot_completed 2>$null
            if ($boot -and $boot.Trim() -eq "1") {
                break
            }
            Write-Host "." -NoNewline
            Start-Sleep -Seconds 2
        }
        Write-Host ""
        Write-Host "System Android załadowany pomyślnie!" -ForegroundColor Green

        # Odśwież listę urządzeń
        $newDevices = @()
        foreach ($line in (& $ADB devices)) {
            if ($line -match "^([^\s]+)\s+device$") {
                $newDevices += $Matches[1]
            }
        }
        $target_device = if ($newDevices.Count -gt 0) { $newDevices[0] } else { "emulator-5554" }
    } elseif ($devices.Count -eq 1) {
        $target_device = $devices[0]
        Write-Host "Wykryto jedno urządzenie: $target_device" -ForegroundColor Cyan
    } else {
        Write-Host "Wykryto wiele urządzeń:" -ForegroundColor Cyan
        for ($i = 0; $i -lt $devices.Count; $i++) {
            Write-Host "[$i] $($devices[$i])"
        }
        $choice = Read-Host "Wybierz numer urządzenia (domyślnie 0)"
        if ($choice -match "^\d+$" -and [int]$choice -lt $devices.Count) {
            $target_device = $devices[[int]$choice]
        } else {
            $target_device = $devices[0]
        }
        Write-Host "Wybrano: $target_device" -ForegroundColor Green
    }

    Write-Host ""
    Write-Host "Budowanie aplikacji (assembleDebug)..." -ForegroundColor Cyan
    & .\gradlew.bat assembleDebug

    $APK_PATH = Join-Path $PROJECT_ROOT "app\build\outputs\apk\debug\app-debug.apk"
    if (-not (Test-Path $APK_PATH)) {
        $APK_PATH = Join-Path $PROJECT_ROOT "app-debug.apk"
    }

    if (-not (Test-Path $APK_PATH)) {
        Write-Error "Nie znaleziono pliku APK do instalacji: $APK_PATH"
        return
    }

    Write-Host "Instalacja aplikacji na urządzeniu $target_device ($APK_PATH)..." -ForegroundColor Cyan
    & $ADB -s $target_device install -r $APK_PATH

    Write-Host "Uruchamianie aplikacji Leniwiec..." -ForegroundColor Cyan
    & $ADB -s $target_device shell am force-stop com.example.leniwiec
    & $ADB -s $target_device shell am start -n com.example.leniwiec/com.example.leniwiec.MainActivity

    Write-Host ""
    Write-Host "==========================================" -ForegroundColor Green
    Write-Host "  Sukces! Leniwiec uruchomiony na Android! " -ForegroundColor Green
    Write-Host "==========================================" -ForegroundColor Green
}

# Główna logika wyboru trybu
Show-Header

if ($Mode -eq "Web" -or $Mode -eq "Windows") {
    Start-WindowsApp
} elseif ($Mode -eq "Android") {
    Start-AndroidApp
} else {
    Write-Host "Wybierz sposób uruchomienia:" -ForegroundColor Cyan
    Write-Host "  [1] Android (Emulator / Telefon USB)  [Domyślnie]"
    Write-Host "  [2] Windows 11 (Aplikacja okienkowa / Web)"
    Write-Host ""
    
    $choice = Read-Host "Wybór [1/2] (domyślnie 1)"
    if ($choice -eq "2") {
        Start-WindowsApp
    } else {
        Start-AndroidApp
    }
}
