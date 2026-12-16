$ErrorActionPreference = "Stop"
$version = (Get-Content "$PSScriptRoot/../src-tauri/tauri.conf.json" -Raw | ConvertFrom-Json).version
$zip = Get-Item "$PSScriptRoot/../build/windows/ENTRA-$version-Windows-x64-Portable.zip"
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class EntraSmokeWindow {
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
}
'@
$temp = New-Item -Type Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "ENTRA 验证 $([guid]::NewGuid())")
$root = Join-Path $temp.FullName "ENTRA"
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = $listener.LocalEndpoint.Port
$listener.Stop()

function Wait-EntraCondition([scriptblock]$Check, [string]$Failure) {
  $deadline = [DateTime]::UtcNow.AddSeconds(45)
  do {
    if (& $Check) { return }
    Start-Sleep -Milliseconds 200
  } while ([DateTime]::UtcNow -lt $deadline)
  throw $Failure
}

function Invoke-EntraFixture($Route, $Payload) {
  $url = "http://127.0.0.1:$port/api/$Route"
  if ($Payload) {
    return Invoke-RestMethod $url -Headers $headers -Method Post -Body ($Payload | ConvertTo-Json -Compress) -ContentType "application/json" -TimeoutSec 5
  }
  return Invoke-RestMethod $url -Headers $headers -TimeoutSec 5
}

try {
  Expand-Archive -LiteralPath $zip.FullName -DestinationPath $temp.FullName
  New-Item -ItemType File -Path "$root/portable.flag" | Out-Null
  $env:ENTRA_DESKTOP_PORT = "$port"
  $env:ENTRA_SIMULATED_PROVIDERS = "1"
  Remove-Item Env:ENTRA_DATA_DIR -ErrorAction SilentlyContinue
  foreach ($attempt in 1,2) {
    $workspace = "$root/data/workspace"
    $started = [DateTime]::UtcNow
    $desktop = Start-Process "$root/ENTRA.exe" -WorkingDirectory $temp.FullName -PassThru
    try {
      Wait-EntraCondition {
        $desktop.Refresh()
        if ($desktop.HasExited) { throw "Desktop exited before connection" }
        if (($desktop.MainWindowHandle -eq [IntPtr]::Zero) -or !(Test-Path "$root/data/workspace.json")) { return $false }
        if ((Get-Item "$root/data/workspace.json").LastWriteTimeUtc -lt $started) { return $false }
        try {
          $health = Invoke-RestMethod "http://127.0.0.1:$port/health" -TimeoutSec 2
          return $health.ok -and $health.version -eq $version
        } catch { return $false }
      } "Desktop did not connect"
      $hash = (Get-FileHash "$workspace/server-identity.json").Hash
      if ($attempt -eq 1) { $identity = $hash }
      if ($hash -ne $identity) { throw "Workspace identity changed after moving" }
      $headers = @{ Authorization = "Bearer " + (Get-Content "$workspace/local-token" -Raw).Trim() }
      if ($attempt -eq 1) {
        $agent = (Invoke-EntraFixture "agents" @{ name = "Portable QA"; providerId = "simulated" }).agent
        $chat = (Invoke-EntraFixture "conversations" @{ agentId = $agent.id; title = "Portable QA" }).conversation
        $route = "conversations/$($chat.id)"
      }
      Invoke-EntraFixture "$route/prompt" @{ content = "Portable test $attempt" } | Out-Null
      Wait-EntraCondition {
        $messages = (Invoke-EntraFixture "$route/messages").messages
        return $messages.Count -eq (2 * $attempt) -and $messages[-1].role -eq "assistant" -and $messages[-1].content
      } "The simulated conversation did not continue"
      $window = $desktop.MainWindowHandle
      if (!$desktop.CloseMainWindow()) { throw "Cannot close window" }
      Wait-EntraCondition {
        $desktop.Refresh()
        return !$desktop.HasExited -and ![EntraSmokeWindow]::IsWindowVisible($window)
      } "Closing the window did not hide it to the tray"
      Invoke-RestMethod "http://127.0.0.1:$port/health" -TimeoutSec 3 | Out-Null
    } finally {
      if (!$desktop.HasExited) { $desktop.Kill(); $desktop.WaitForExit() }
      Wait-EntraCondition { !(Test-Path "$workspace/.daemon.lock") } "Daemon did not release its workspace"
    }
    if ($attempt -eq 1) {
      Wait-EntraCondition {
        try { [IO.Directory]::Move($root, "$root moved"); return $true }
        catch [IO.IOException] { return $false }
        catch [UnauthorizedAccessException] { return $false }
      } "WebView2 did not release the portable directory"
      $root = "$root moved"
      if ((Get-FileHash -LiteralPath "$root/data/workspace/server-identity.json").Hash -ne $identity) {
        throw "Portable directory move did not preserve workspace identity before restart"
      }
    }
  }
} finally {
  # The WebView2 subprocesses may still hold their profile after the shell exits.
  Wait-EntraCondition {
    if (!(Test-Path $temp.FullName)) { return $true }
    try { Remove-Item $temp.FullName -Recurse -Force; return $true } catch { return $false }
  } "Could not remove the temporary test directory"
}
