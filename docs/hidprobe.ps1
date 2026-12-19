# Read-only: opens each present HID interface with no access rights (as hidapi
# does during enumeration) and reads its strings, with a 3 s limit per device.
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;
public static class HidProbe {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr sec, uint d, uint f, IntPtr t);
  [DllImport("hid.dll")] static extern bool HidD_GetProductString(SafeFileHandle h, byte[] b, int l);
  [DllImport("hid.dll")] static extern bool HidD_GetSerialNumberString(SafeFileHandle h, byte[] b, int l);
  [DllImport("hid.dll")] static extern bool HidD_GetManufacturerString(SafeFileHandle h, byte[] b, int l);
  public static string Run(string path) {
    string step = "open";
    string result = null;
    var t = new Thread(() => {
      using (var h = CreateFileW(path, 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
        if (h.IsInvalid) { result = "open failed " + Marshal.GetLastWin32Error(); return; }
        var b = new byte[512];
        step = "serial"; HidD_GetSerialNumberString(h, b, b.Length);
        step = "manufacturer"; HidD_GetManufacturerString(h, b, b.Length);
        step = "product"; b = new byte[512]; HidD_GetProductString(h, b, b.Length);
        result = "ok " + System.Text.Encoding.Unicode.GetString(b).TrimEnd('\0');
      }
    });
    t.IsBackground = true;
    t.Start();
    return t.Join(3000) ? result : "HUNG at " + step;
  }
}
"@
Get-PnpDevice -PresentOnly | Where-Object InstanceId -like 'HID\*' | ForEach-Object {
  $path = '\\?\' + $_.InstanceId.Replace('\', '#') + '#{4d1e55b2-f16f-11cf-88cb-001111000030}'
  '{0}  {1}' -f $_.InstanceId, [HidProbe]::Run($path)
}
