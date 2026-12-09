# Vibe Controller key helper. Reads one JSON command per line on stdin.
# Ops: open (url, target), focus (target), keys (keys, target), type (text, enter, target),
#      seq (steps[], target), fg (report the foreground window proc, title, and exe path).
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

function Get-CodexWindow {
  # Codex Desktop's MSIX executable is named ChatGPT.exe inside WindowsApps\OpenAI.Codex_*.
  # Filtering by package path keeps it distinct from the regular ChatGPT desktop app.
  $procs = Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue | Where-Object {
    $_.MainWindowHandle -ne 0 -and ($_.Path -like '*OpenAI.Codex*' -or $_.ProcessName -eq 'Codex')
  }
  $main = $procs | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle -notmatch '^(Mini|Notch|Dictation|Overlay)$' } | Select-Object -First 1
  if (-not $main) { $main = $procs | Select-Object -First 1 }
  if ($main) { return $main.MainWindowHandle }
  return [IntPtr]::Zero
}

function Get-AntigravityWindow {
  $procs = Get-Process -Name Antigravity -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
  $main = $procs | Where-Object { $_.MainWindowTitle } | Select-Object -First 1
  if (-not $main) { $main = $procs | Select-Object -First 1 }
  if ($main) { return $main.MainWindowHandle }
  return [IntPtr]::Zero
}

function Focus-Window([IntPtr]$h) {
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

function Focus-Target([string]$target) {
  if ($target -eq 'antigravity') {
    $h = Get-AntigravityWindow
    if ($h -eq [IntPtr]::Zero) {
      $running = Get-Process -Name Antigravity -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($running) {
        try { Start-Process 'antigravity://'; Start-Sleep -Milliseconds 350 } catch {}
        $h = Get-AntigravityWindow
      }
    }
    return (Focus-Window $h)
  }
  if ($target -eq 'codex') {
    $h = Get-CodexWindow
    if ($h -eq [IntPtr]::Zero) {
      # Codex can hide in the system tray with no visible MainWindowHandle.
      # codex://launch shows the primary window without navigating away from the open thread.
      $running = Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -like '*OpenAI.Codex*' -or $_.ProcessName -eq 'Codex'
      } | Select-Object -First 1
      if ($running) {
        try { Start-Process 'codex://launch'; Start-Sleep -Milliseconds 350 } catch {}
        $h = Get-CodexWindow
      }
    }
    return (Focus-Window $h)
  }
  return (Focus-Window (Get-ClaudeWindow))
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
    $target = if ($cmd.target) { [string]$cmd.target } else { 'claude' }
    switch ($cmd.op) {
      'open' {
        Start-Process $cmd.url
        Start-Sleep -Milliseconds 400
        Focus-Target $target | Out-Null
        [Console]::Out.WriteLine("ok open $target")
      }
      'focus' {
        $r = Focus-Target $target
        [Console]::Out.WriteLine("ok focus $target $r")
      }
      'fg' {
        $h = [DeckWin]::GetForegroundWindow()
        $pid2 = [uint32]0
        [DeckWin]::GetWindowPid($h, [ref]$pid2) | Out-Null
        $sb = New-Object System.Text.StringBuilder 512
        [DeckWin]::GetWindowText($h, $sb, 512) | Out-Null
        $name = ''
        $exe = ''
        try {
          $p = Get-Process -Id $pid2 -ErrorAction Stop
          $name = $p.ProcessName
          try { if ($p.Path) { $exe = $p.Path } } catch {}
        } catch {}
        [Console]::Out.WriteLine('fg ' + (@{ proc = $name; title = $sb.ToString(); path = $exe } | ConvertTo-Json -Compress))
      }
      'keys' {
        $r = Focus-Target $target
        if ($r) { [System.Windows.Forms.SendKeys]::SendWait($cmd.keys) }
        [Console]::Out.WriteLine("ok keys $target $r")
      }
      'type' {
        $r = Focus-Target $target
        if ($r) {
          [System.Windows.Forms.SendKeys]::SendWait((Escape-SendKeys $cmd.text))
          if ($cmd.enter) { Start-Sleep -Milliseconds 120; [System.Windows.Forms.SendKeys]::SendWait('{ENTER}') }
        }
        [Console]::Out.WriteLine("ok type $target $r")
      }
      'seq' {
        $r = Focus-Target $target
        if ($r -and $cmd.steps) {
          foreach ($step in $cmd.steps) {
            if ($null -ne $step.wait) {
              Start-Sleep -Milliseconds ([int]$step.wait)
            } elseif ($null -ne $step.keys) {
              [System.Windows.Forms.SendKeys]::SendWait([string]$step.keys)
            } elseif ($null -ne $step.type) {
              [System.Windows.Forms.SendKeys]::SendWait((Escape-SendKeys ([string]$step.type)))
              if ($step.enter) { Start-Sleep -Milliseconds 120; [System.Windows.Forms.SendKeys]::SendWait('{ENTER}') }
            }
          }
        }
        [Console]::Out.WriteLine("ok seq $target $r")
      }
      default { [Console]::Out.WriteLine("unknown $($cmd.op)") }
    }
  } catch {
    [Console]::Out.WriteLine("err $($_.Exception.Message)")
  }
}
