// Write-perimeter race, Windows "server" side. Same steps as creator.mjs, with
// an optional directory handle opened without FILE_SHARE_DELETE (or with it,
// as a control) on the allowed directory, per operation or for the whole run.
// Synthetic data only. Loaded by run-windows.ps1 through Add-Type.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class WinPerimeter {
  const uint GENERIC_READ = 0x80000000, FILE_READ_ATTRIBUTES = 0x80;
  const uint SHARE_READ = 1, SHARE_WRITE = 2, SHARE_DELETE = 4;
  const uint OPEN_EXISTING = 3, FILE_FLAG_BACKUP_SEMANTICS = 0x02000000, FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;

  [StructLayout(LayoutKind.Sequential)]
  struct BY_HANDLE_FILE_INFORMATION {
    public uint Attributes; public long Creation, Access, Write; public uint VolumeSerial, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle handle, out BY_HANDLE_FILE_INFORMATION info);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateHardLinkW(string link, string existing, IntPtr security);

  static SafeFileHandle Open(string path, uint access, uint share) {
    return CreateFileW(@"\\?\" + path, access, share, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
  }

  static string Id(string path) {
    using (var h = Open(path, FILE_READ_ATTRIBUTES, SHARE_READ | SHARE_WRITE | SHARE_DELETE)) {
      if (h.IsInvalid) return null;
      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(h, out info)) return null;
      return info.VolumeSerial + ":" + info.IndexHigh + ":" + info.IndexLow;
    }
  }

  static string Chain(string vault, string[] allowed) {
    var current = vault;
    var ids = new List<string>();
    var root = Id(current); if (root == null) return null; ids.Add(root);
    foreach (var segment in allowed) {
      current = Path.Combine(current, segment);
      if (!Directory.Exists(current)) return null;
      var id = Id(current); if (id == null) return null; ids.Add(id);
    }
    return string.Join("/", ids);
  }

  static string Find(string vault, string name, string id) {
    try {
      foreach (var file in Directory.EnumerateFiles(vault, name, SearchOption.AllDirectories))
        if (Id(file) == id) return file.Substring(vault.Length + 1).Replace(Path.DirectorySeparatorChar, '/');
    } catch (Exception) { }
    return "unlocated";
  }

  static string Json(Dictionary<string, object> d) {
    var parts = new List<string>();
    foreach (var kv in d) {
      string v;
      if (kv.Value is string) v = "\"" + ((string)kv.Value).Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
      else if (kv.Value is Dictionary<string, int>) {
        var inner = new List<string>();
        foreach (var e in (Dictionary<string, int>)kv.Value) inner.Add("\"" + e.Key + "\":" + e.Value);
        v = "{" + string.Join(",", inner) + "}";
      } else if (kv.Value is List<string>) {
        var inner = new List<string>();
        foreach (var e in (List<string>)kv.Value) inner.Add("\"" + e.Replace("\\", "\\\\") + "\"");
        v = "[" + string.Join(",", inner) + "]";
      } else v = Convert.ToString(kv.Value, System.Globalization.CultureInfo.InvariantCulture).ToLowerInvariant();
      parts.Add("\"" + kv.Key + "\":" + v);
    }
    return "{" + string.Join(",", parts) + "}";
  }

  static void Count(Dictionary<string, int> d, string key) { int n; d.TryGetValue(key, out n); d[key] = n + 1; }

  public static SafeFileHandle HoldOpen(string path, bool shareDelete) {
    var h = Open(Path.GetFullPath(path), GENERIC_READ, shareDelete ? (SHARE_READ | SHARE_WRITE | SHARE_DELETE) : (SHARE_READ | SHARE_WRITE));
    if (h.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "hold");
    return h;
  }

  /// hold: none | perop | perop-sharedelete | persistent | perop-chain
  public static string Run(string vault, string allowedRel, string stageDir, int count, string hold, string outFile, string startFile) {
    vault = Path.GetFullPath(vault);
    var allowed = allowedRel.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
    var allowedDir = Path.Combine(vault, Path.Combine(allowed));
    Directory.CreateDirectory(stageDir);
    uint share = hold == "perop-sharedelete" ? (SHARE_READ | SHARE_WRITE | SHARE_DELETE) : (SHARE_READ | SHARE_WRITE);
    var linkErrors = new Dictionary<string, int>();
    var examples = new List<string>();
    int attempts = 0, refused = 0, created = 0, inPlace = 0, displaced = 0, chainChanged = 0, undetected = 0, holdRefused = 0;
    SafeFileHandle persistent = null;
    if (hold == "persistent") {
      // The racer is already running: retry until the directory is in place.
      var until = DateTime.UtcNow.AddSeconds(10);
      for (;;) {
        persistent = Open(allowedDir, GENERIC_READ, share);
        if (!persistent.IsInvalid) break;
        if (DateTime.UtcNow > until) throw new Win32Exception(Marshal.GetLastWin32Error(), "persistent hold");
        System.Threading.Thread.Sleep(1);
      }
    }
    if (startFile != null && startFile != "") File.WriteAllText(startFile, "go");
    var watch = System.Diagnostics.Stopwatch.StartNew();
    for (int i = 0; i < count; i++) {
      attempts++;
      var name = "note-win-" + i + ".md";
      var stage = Path.Combine(stageDir, "stage-" + i + ".tmp");
      File.WriteAllText(stage, "synthetic note " + i + "\n");
      var stageId = Id(stage);
      var held = new List<SafeFileHandle>();
      try {
        if (hold.StartsWith("perop")) {
          var targets = new List<string>();
          if (hold == "perop-chain") { var c = vault; foreach (var s in allowed) { c = Path.Combine(c, s); targets.Add(c); } }
          else targets.Add(allowedDir);
          bool ok = true;
          foreach (var t in targets) {
            var h = Open(t, GENERIC_READ, share);
            if (h.IsInvalid) { ok = false; break; }
            held.Add(h);
          }
          if (!ok) { holdRefused++; refused++; continue; }
        }
        var before = Chain(vault, allowed);
        if (before == null) { refused++; continue; }
        var target = Path.Combine(allowedDir, name);
        if (!CreateHardLinkW(@"\\?\" + target, @"\\?\" + stage, IntPtr.Zero)) {
          Count(linkErrors, "win32:" + Marshal.GetLastWin32Error());
          continue;
        }
        created++;
        var after = Chain(vault, allowed);
        bool changed = after != before;
        if (changed) chainChanged++;
        if (File.Exists(target) && Id(target) == stageId) inPlace++;
        else {
          displaced++;
          if (!changed) undetected++;
          if (examples.Count < 3) examples.Add(Find(vault, name, stageId));
        }
      } finally {
        foreach (var h in held) h.Dispose();
        try { File.Delete(stage); } catch (Exception) { }
      }
    }
    if (persistent != null) persistent.Dispose();
    var result = new Dictionary<string, object> {
      {"role","creator"},{"platform","win32"},{"hold",hold},{"allowed",allowedRel},{"attempts",attempts},
      {"refusedBeforeLink",refused},{"holdRefused",holdRefused},{"linkErrors",linkErrors},{"created",created},{"inPlace",inPlace},
      {"displaced",displaced},{"chainChanged",chainChanged},{"displacedUndetected",undetected},{"displacedExamples",examples},
      {"elapsedMs",watch.ElapsedMilliseconds}
    };
    var json = Json(result);
    File.WriteAllText(outFile, json);
    return json;
  }
}
