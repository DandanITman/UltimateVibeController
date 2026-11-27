# Claude Deck key helper. Reads one JSON command per line on stdin.
# Ops: open (url), focus, keys (SendKeys string), type (text + optional Enter), fg (report the foreground window).
$ErrorActionPreference = 'Continue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class DeckWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr p);
  [DllImport("user32.dll", EntryPoint = "GetWindowThreadProcessId")] public static extern uint GetWindowPid(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
"@

function Get-ClaudeWindow {
  $procs = Get-Process -Name claude -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.Path -like '*AnthropicClaude*' }
  $main = $procs | Where-Object { $_.MainWindowTitle -eq 'Claude' } | Select-Object -First 1
  if (-not $main) { $main = $procs | Select-Object -First 1 }
  if ($main) { return $main.MainWindowHandle }
  return [IntPtr]::Zero
}

function Focus-Claude {
  $h = Get-ClaudeWindow
  if ($h -eq [IntPtr]::Zero) { return $false }
  if ([DeckWin]::IsIconic($h)) { [DeckWin]::ShowWindow($h, 9) | Out-Null }
  if ([DeckWin]::GetForegroundWindow() -eq $h) { return $true }
  $fg = [DeckWin]::GetForegroundWindow()
  $fgThread = [DeckWin]::GetWindowThreadProcessId($fg, [IntPtr]::Zero)
  $me = [DeckWin]::GetCurrentThreadId()
  [DeckWin]::AttachThreadInput($me, $fgThread, $true) | Out-Null
  [DeckWin]::BringWindowToTop($h) | Out-Null
  [DeckWin]::SetForegroundWindow($h) | Out-Null
  [DeckWin]::AttachThreadInput($me, $fgThread, $false) | Out-Null
  if ([DeckWin]::GetForegroundWindow() -ne $h) {
    # Fallback: a Shift tap gives this process the right to change the foreground window.
    [DeckWin]::keybd_event(0x10, 0, 0, [UIntPtr]::Zero)
    [DeckWin]::keybd_event(0x10, 0, 2, [UIntPtr]::Zero)
    [DeckWin]::SetForegroundWindow($h) | Out-Null
  }
  Start-Sleep -Milliseconds 150
  return ([DeckWin]::GetForegroundWindow() -eq $h)
}

function Escape-SendKeys([string]$s) {
  return ($s -replace '([+^%~(){}\[\]])', '{$1}')
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  try {
    $cmd = $line | ConvertFrom-Json
    switch ($cmd.op) {
      'open' { Start-Process $cmd.url; Start-Sleep -Milliseconds 400; Focus-Claude | Out-Null; [Console]::Out.WriteLine('ok open') }
      'focus' { $r = Focus-Claude; [Console]::Out.WriteLine("ok focus $r") }
      'fg' {
        $h = [DeckWin]::GetForegroundWindow()
        $pid2 = [uint32]0
        [DeckWin]::GetWindowPid($h, [ref]$pid2) | Out-Null
        $sb = New-Object System.Text.StringBuilder 512
        [DeckWin]::GetWindowText($h, $sb, 512) | Out-Null
        $name = ''
        try { $name = (Get-Process -Id $pid2 -ErrorAction Stop).ProcessName } catch {}
        [Console]::Out.WriteLine('fg ' + (@{ proc = $name; title = $sb.ToString() } | ConvertTo-Json -Compress))
      }
      'keys' {
        $r = Focus-Claude
        if ($r) { [System.Windows.Forms.SendKeys]::SendWait($cmd.keys) }
        [Console]::Out.WriteLine("ok keys $r")
      }
      'type' {
        $r = Focus-Claude
        if ($r) {
          [System.Windows.Forms.SendKeys]::SendWait((Escape-SendKeys $cmd.text))
          if ($cmd.enter) { Start-Sleep -Milliseconds 120; [System.Windows.Forms.SendKeys]::SendWait('{ENTER}') }
        }
        [Console]::Out.WriteLine("ok type $r")
      }
      default { [Console]::Out.WriteLine("unknown $($cmd.op)") }
    }
  } catch {
    [Console]::Out.WriteLine("err $($_.Exception.Message)")
  }
}
