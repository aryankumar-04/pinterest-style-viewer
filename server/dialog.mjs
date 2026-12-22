import { spawn } from 'node:child_process';

const FOLDER_DIALOG_SCRIPT = `
$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

namespace MosaicPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  internal class FileOpenDialogCom {}

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IMosaicShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IMosaicShellItem ppsi);
    void GetDisplayName(uint sigdnName, out IntPtr ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IMosaicShellItem psi, uint hint, out int piOrder);
  }

  [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IMosaicFileOpenDialog {
    [PreserveSig] int Show(IntPtr hwndOwner);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IMosaicShellItem psi);
    void SetFolder(IMosaicShellItem psi);
    void GetFolder(out IMosaicShellItem ppsi);
    void GetCurrentSelection(out IMosaicShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IMosaicShellItem ppsi);
    void AddPlace(IMosaicShellItem psi, int alignment);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
    void GetResults(out IntPtr ppenum);
    void GetSelectedItems(out IntPtr ppsai);
  }

  public static class ExplorerFolderDialog {
    [StructLayout(LayoutKind.Sequential)]
    private struct RECT {
      public int left;
      public int top;
      public int right;
      public int bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MONITORINFO {
      public uint cbSize;
      public RECT rcMonitor;
      public RECT rcWork;
      public uint dwFlags;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetProcessDPIAware();

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHCreateItemFromParsingName(
      string pszPath,
      IntPtr pbc,
      ref Guid riid,
      [MarshalAs(UnmanagedType.Interface)] out IMosaicShellItem ppv
    );

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateWindowEx(
      uint dwExStyle,
      string lpClassName,
      string lpWindowName,
      uint dwStyle,
      int x,
      int y,
      int nWidth,
      int nHeight,
      IntPtr hWndParent,
      IntPtr hMenu,
      IntPtr hInstance,
      IntPtr lpParam
    );

    [DllImport("user32.dll")]
    private static extern bool DestroyWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);
    private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);

    private const uint WS_POPUP = 0x80000000;
    private const uint WS_EX_TOPMOST = 0x00000008;
    private const uint WS_EX_TOOLWINDOW = 0x00000080;
    private const uint WS_EX_LAYERED = 0x00080000;
    private const uint LWA_ALPHA = 0x00000002;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private const uint MONITOR_DEFAULTTOPRIMARY = 0x00000001;
    private const uint MONITOR_DEFAULTTONEAREST = 0x00000002;

    private const uint PICK_FOLDERS = 0x00000020;
    private const uint FORCE_FILESYSTEM = 0x00000040;
    private const uint NO_CHANGE_DIR = 0x00000008;
    private const uint SIGDN_FILESYSPATH = 0x80058000;
    private const int ERR_CANCELLED = unchecked((int)0x800704C7);

    public static void EnableDpiAwareness() {
      try {
        if (SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
          return;
        }
      } catch (EntryPointNotFoundException) {
        // Older Windows without SetProcessDpiAwarenessContext: fall back below
      } catch (DllNotFoundException) {
        return;
      }

      try {
        SetProcessDPIAware();
      } catch {
        // Ignore on unsupported systems
      }
    }

    private static void BringToFront(IntPtr hwnd, IntPtr fgHwnd) {
      uint curThread = GetCurrentThreadId();
      uint fgThread = fgHwnd != IntPtr.Zero ? GetWindowThreadProcessId(fgHwnd, IntPtr.Zero) : 0;
      bool attached = false;
      try {
        if (fgThread != 0 && fgThread != curThread) {
          attached = AttachThreadInput(curThread, fgThread, true);
        }
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
      } finally {
        if (attached) {
          AttachThreadInput(curThread, fgThread, false);
        }
      }
    }

    private static IntPtr CreateOwnerWindow() {
      int x = 0;
      int y = 0;
      IntPtr fg = GetForegroundWindow();
      IntPtr monitor = fg != IntPtr.Zero
        ? MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST)
        : MonitorFromWindow(IntPtr.Zero, MONITOR_DEFAULTTOPRIMARY);

      if (monitor != IntPtr.Zero) {
        MONITORINFO mi = new MONITORINFO();
        mi.cbSize = (uint)Marshal.SizeOf(typeof(MONITORINFO));
        if (GetMonitorInfo(monitor, ref mi)) {
          x = (mi.rcWork.left + mi.rcWork.right) / 2;
          y = (mi.rcWork.top + mi.rcWork.bottom) / 2;
        }
      }

      IntPtr hwnd = CreateWindowEx(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED,
        "STATIC",
        string.Empty,
        WS_POPUP,
        x, y, 1, 1,
        IntPtr.Zero,
        IntPtr.Zero,
        IntPtr.Zero,
        IntPtr.Zero
      );

      if (hwnd != IntPtr.Zero) {
        SetLayeredWindowAttributes(hwnd, 0, 0, LWA_ALPHA);
        SetWindowPos(hwnd, HWND_TOPMOST, x, y, 1, 1, SWP_SHOWWINDOW);
        BringToFront(hwnd, fg);
      }
      return hwnd;
    }

    public static string PickFolder(string initialPath) {
      IntPtr ownerHwnd = CreateOwnerWindow();
      IMosaicFileOpenDialog dlg = null;
      try {
        dlg = (IMosaicFileOpenDialog)new FileOpenDialogCom();
        uint opts;
        dlg.GetOptions(out opts);
        dlg.SetOptions(opts | PICK_FOLDERS | FORCE_FILESYSTEM | NO_CHANGE_DIR);
        dlg.SetTitle("Select Mosaic image folder");

        if (!string.IsNullOrEmpty(initialPath)) {
          Guid shellItemIid = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
          IMosaicShellItem initItem;
          if (SHCreateItemFromParsingName(initialPath, IntPtr.Zero, ref shellItemIid, out initItem) == 0 && initItem != null) {
            try {
              dlg.SetFolder(initItem);
            } finally {
              Marshal.ReleaseComObject(initItem);
            }
          }
        }

        int hr = dlg.Show(ownerHwnd);
        if (hr == ERR_CANCELLED) {
          return null;
        }
        if (hr != 0) {
          Marshal.ThrowExceptionForHR(hr);
        }

        IMosaicShellItem resultItem;
        dlg.GetResult(out resultItem);
        if (resultItem == null) {
          return null;
        }
        try {
          IntPtr namePtr;
          resultItem.GetDisplayName(SIGDN_FILESYSPATH, out namePtr);
          if (namePtr == IntPtr.Zero) {
            return null;
          }
          try {
            return Marshal.PtrToStringUni(namePtr);
          } finally {
            Marshal.FreeCoTaskMem(namePtr);
          }
        } finally {
          Marshal.ReleaseComObject(resultItem);
        }
      } finally {
        if (dlg != null) {
          Marshal.ReleaseComObject(dlg);
        }
        if (ownerHwnd != IntPtr.Zero) {
          DestroyWindow(ownerHwnd);
        }
      }
    }
  }
}
"@

[MosaicPicker.ExplorerFolderDialog]::EnableDpiAwareness()
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()

[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) {
    break
  }
  $cmd = $line.Trim()
  if (-not $cmd) {
    continue
  }
  if ($cmd -eq 'QUIT') {
    break
  }
  if ($cmd.StartsWith('PICK:')) {
    $b64 = $cmd.Substring(5)
    $init = $null
    if ($b64) {
      try {
        $decoded = $utf8NoBom.GetString([Convert]::FromBase64String($b64))
        if ($decoded -and (Test-Path -LiteralPath $decoded -PathType Container)) {
          $init = $decoded
        }
      } catch {
        $init = $null
      }
    }
    try {
      $picked = [MosaicPicker.ExplorerFolderDialog]::PickFolder($init)
      if ($picked) {
        $outB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($picked))
        [Console]::Out.WriteLine("OK:$outB64")
      } else {
        [Console]::Out.WriteLine('CANCEL')
      }
    } catch {
      $errB64 = [Convert]::ToBase64String($utf8NoBom.GetBytes($_.Exception.Message))
      [Console]::Out.WriteLine("ERR:$errB64")
    }
    [Console]::Out.Flush()
  }
}
`;

let activeDialogPromise = null;
let currentHelper = null;
let shuttingDown = false;
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) {
    return;
  }
  exitHookInstalled = true;
  process.on('exit', () => {
    const helper = currentHelper;
    currentHelper = null;
    if (helper?.child) {
      try {
        helper.child.kill();
      } catch {
        // Ignore if already exited
      }
    }
  });
}

function handleHelperLine(helper, line) {
  if (line === 'READY') {
    helper.ready = true;
    helper.settleReady(true);
    return;
  }

  if (!helper.pending) {
    return;
  }

  if (line.startsWith('OK:')) {
    try {
      const selected = Buffer.from(line.slice(3), 'base64').toString('utf8').trim();
      if (selected) {
        helper.settlePending({ cancelled: false, path: selected });
      } else {
        helper.settlePending({ cancelled: true, path: null });
      }
    } catch {
      helper.settlePending({ cancelled: true, path: null });
    }
    return;
  }

  if (line === 'CANCEL' || line.startsWith('ERR:')) {
    helper.settlePending({ cancelled: true, path: null });
  }
}

function startHelper() {
  installExitHook();

  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NoLogo', '-STA', '-Command', FOLDER_DIALOG_SCRIPT],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let readySettled = false;
  let resolveReady;
  const readyPromise = new Promise((resolve) => {
    resolveReady = resolve;
  });

  const helper = {
    child,
    ready: false,
    readyPromise,
    stdoutBuffer: '',
    pending: null,
    settleReady(ok) {
      if (!readySettled) {
        readySettled = true;
        resolveReady(ok);
      }
    },
    settlePending(result) {
      if (helper.pending) {
        const resolve = helper.pending;
        helper.pending = null;
        resolve(result);
      }
    },
  };

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    if (currentHelper === helper) {
      currentHelper = null;
    }
    helper.settleReady(false);
    helper.settlePending({ cancelled: true, path: null });
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    helper.stdoutBuffer += chunk;
    let newlineIdx;
    while ((newlineIdx = helper.stdoutBuffer.indexOf('\n')) !== -1) {
      const line = helper.stdoutBuffer.slice(0, newlineIdx).replace(/\r$/, '');
      helper.stdoutBuffer = helper.stdoutBuffer.slice(newlineIdx + 1);
      if (line) {
        handleHelperLine(helper, line);
      }
    }
  });

  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.on('error', cleanup);
  child.on('close', cleanup);

  currentHelper = helper;
  return helper;
}

function ensureHelper() {
  if (shuttingDown) {
    return null;
  }
  if (currentHelper && currentHelper.child.exitCode === null && currentHelper.child.signalCode === null) {
    return currentHelper;
  }
  return startHelper();
}

export function warmWindowsFolderPicker() {
  if (process.platform !== 'win32' || shuttingDown) {
    return;
  }
  ensureHelper();
}

export function closeWindowsFolderPicker() {
  shuttingDown = true;
  const helper = currentHelper;
  currentHelper = null;
  if (!helper) {
    return Promise.resolve();
  }

  helper.settleReady(false);
  helper.settlePending({ cancelled: true, path: null });

  if (helper.child.exitCode !== null || helper.child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      resolve();
    };

    const timer = setTimeout(() => {
      try {
        helper.child.kill();
      } catch {
        // Ignore if already exited
      }
      finish();
    }, 500);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    helper.child.once('close', finish);

    try {
      if (helper.child.stdin && !helper.child.stdin.destroyed) {
        helper.child.stdin.write('QUIT\n', 'utf8');
        helper.child.stdin.end();
      } else {
        helper.child.kill();
      }
    } catch {
      try {
        helper.child.kill();
      } catch {
        // Ignore if already exited
      }
      finish();
    }
  });
}

export function pickWindowsFolder(initialPath) {
  if (activeDialogPromise) {
    return activeDialogPromise;
  }

  activeDialogPromise = (async () => {
    const helper = ensureHelper();
    if (!helper) {
      return { cancelled: true, path: null };
    }

    const isReady = helper.ready ? true : await helper.readyPromise;
    if (!isReady || shuttingDown || currentHelper !== helper) {
      return { cancelled: true, path: null };
    }

    const trimmed = typeof initialPath === 'string' ? initialPath.trim() : '';
    const b64 = trimmed ? Buffer.from(trimmed, 'utf8').toString('base64') : '';

    return new Promise((resolve) => {
      helper.pending = resolve;
      try {
        helper.child.stdin.write(`PICK:${b64}\n`, 'utf8');
      } catch {
        helper.settlePending({ cancelled: true, path: null });
      }
    });
  })().finally(() => {
    activeDialogPromise = null;
  });

  return activeDialogPromise;
}
