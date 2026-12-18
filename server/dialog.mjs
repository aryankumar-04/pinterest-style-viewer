import { spawn } from 'node:child_process';

const FOLDER_DIALOG_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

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
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHCreateItemFromParsingName(
      string pszPath,
      IntPtr pbc,
      ref Guid riid,
      [MarshalAs(UnmanagedType.Interface)] out IMosaicShellItem ppv
    );

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    private const uint PICK_FOLDERS = 0x00000020;
    private const uint FORCE_FILESYSTEM = 0x00000040;
    private const uint NO_CHANGE_DIR = 0x00000008;
    private const uint SIGDN_FILESYSPATH = 0x80058000;
    private const int ERR_CANCELLED = unchecked((int)0x800704C7);

    public static string PickFolder(IntPtr ownerHwnd, string initialPath) {
      IMosaicFileOpenDialog dlg = (IMosaicFileOpenDialog)new FileOpenDialogCom();
      try {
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

        if (ownerHwnd != IntPtr.Zero) {
          SetForegroundWindow(ownerHwnd);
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
        Marshal.ReleaseComObject(dlg);
      }
    }
  }
}
"@

$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Show()
$owner.Activate()

$init = $env:MOSAIC_INITIAL_PATH
if (-not ($init -and (Test-Path -LiteralPath $init -PathType Container))) {
  $init = $null
}

try {
  $picked = [MosaicPicker.ExplorerFolderDialog]::PickFolder($owner.Handle, $init)
  if ($picked) {
    [Console]::Out.Write($picked)
  }
} finally {
  $owner.Close()
  $owner.Dispose()
}
`;

let activeDialogPromise = null;

export function pickWindowsFolder(initialPath) {
  if (activeDialogPromise) {
    return activeDialogPromise;
  }

  activeDialogPromise = new Promise((resolve) => {
    const env = { ...process.env };
    if (typeof initialPath === 'string' && initialPath.trim()) {
      env.MOSAIC_INITIAL_PATH = initialPath.trim();
    } else {
      delete env.MOSAIC_INITIAL_PATH;
    }

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', FOLDER_DIALOG_SCRIPT],
      {
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });

    child.on('error', () => {
      resolve({ cancelled: true, path: null });
    });

    child.on('close', (code) => {
      const selected = stdout.trim();
      if (code === 0 && selected) {
        resolve({ cancelled: false, path: selected });
      } else {
        resolve({ cancelled: true, path: null });
      }
    });
  }).finally(() => {
    activeDialogPromise = null;
  });

  return activeDialogPromise;
}
