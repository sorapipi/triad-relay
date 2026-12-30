import { execFile } from 'node:child_process';

// The command is invariant. Neither report text nor configuration is executable code.
const WIN_TOAST_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $title = [System.Security.SecurityElement]::Escape($env:TRIAD_NOTIFY_TITLE)
  $body = [System.Security.SecurityElement]::Escape($env:TRIAD_NOTIFY_BODY)
  $audio = if ($env:TRIAD_NOTIFY_SOUND -eq '0') { '<audio silent="true"/>' } else { '' }
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>' + $title +
    '</text><text>' + $body + '</text></binding></visual>' + $audio + '</toast>')
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $icon = New-Object System.Windows.Forms.NotifyIcon
  try {
    $icon.Icon = [System.Drawing.SystemIcons]::Information
    $icon.Visible = $true
    $icon.BalloonTipTitle = $env:TRIAD_NOTIFY_TITLE
    $icon.BalloonTipText = $env:TRIAD_NOTIFY_BODY
    $icon.ShowBalloonTip(3000)
    if ($env:TRIAD_NOTIFY_SOUND -eq '1') {
      [System.Media.SystemSounds]::Exclamation.Play()
    }
    Start-Sleep -Milliseconds 3200
  } finally {
    $icon.Dispose()
  }
}
`;

const MAC_SCRIPT = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"
end run`;
const MAC_SILENT_SCRIPT = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run`;

export function sanitizeNotificationText(text, maxLen = 240) {
  const clean = String(text ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.slice(0, Math.max(0, maxLen)).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

export function createNotifier(options = {}, deps = {}) {
  const { execFileImpl = execFile, platform = process.platform } = deps;

  async function send(title, body) {
    title = sanitizeNotificationText(title, 100);
    body = sanitizeNotificationText(body, 240);
    const sound = options.sound !== false;
    const settings = { shell: false, windowsHide: true, timeout: 5000 };
    let file;
    let args;
    switch (platform) {
      case 'win32':
        file = 'powershell.exe';
        args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_TOAST_SCRIPT];
        settings.timeout = 6000;
        settings.env = {
          ...process.env,
          TRIAD_NOTIFY_TITLE: title,
          TRIAD_NOTIFY_BODY: body,
          TRIAD_NOTIFY_SOUND: sound ? '1' : '0',
        };
        break;
      case 'darwin':
        file = 'osascript';
        args = ['-e', sound ? MAC_SCRIPT : MAC_SILENT_SCRIPT, '--', title, body];
        break;
      case 'linux':
        file = 'notify-send';
        args = ['--', title, body];
        break;
      default:
        return { ok: false, channel: 'fallback', error: 'UNSUPPORTED_PLATFORM' };
    }
    try {
      await new Promise((resolve, reject) => {
        const child = execFileImpl(file, args, settings, error => error ? reject(error) : resolve());
        // Support promise-based adapters as well as Node's callback interface.
        if (typeof child?.then === 'function') child.then(resolve, reject);
      });
      return { ok: true, channel: platform };
    } catch (error) {
      return { ok: false, channel: 'fallback', error: error?.code || error?.message || 'NOTIFY_FAILED' };
    }
  }

  return {
    setOptions(next) {
      options = next;
    },
    async notifyTaskReady(task, project) {
      if (options.enabled === false) return { ok: true, channel: 'disabled' };
      const health = task.report?.health?.raw || task.report?.verdict || 'READY';
      return send(
        `[${project?.name || task.projectId}] 报告已就绪 · 请贴回`,
        `↩️ 请贴回：${task.relayTarget || '目标对话'} | ${task.title} | Health: ${health}`,
      );
    },
    sendTest() {
      return send('triad-relay 测试通知', '本地桌面通知与提示音工作正常。');
    },
  };
}
