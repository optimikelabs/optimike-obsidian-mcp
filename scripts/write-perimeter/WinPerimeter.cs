// Write-perimeter race, Windows side. Same steps as creator.mjs, with an
// optional directory handle opened without FILE_SHARE_DELETE (or with it, as a
// control) on the allowed directory, per operation or for the whole run. Also
// the identity self-test and the independent observer (NTFS change
// notifications). Synthetic data only. Compiled by run-windows.ps1.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;
using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;

public static class WinPerimeter {
  const uint GENERIC_READ = 0x80000000, FILE_READ_ATTRIBUTES = 0x80;
  const uint SHARE_READ = 1, SHARE_WRITE = 2, SHARE_DELETE = 4;
  const uint OPEN_EXISTING = 3, FILE_FLAG_BACKUP_SEMANTICS = 0x02000000, FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
  const uint FILE_ATTRIBUTE_DIRECTORY = 0x10, FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
  const int FileIdInfo = 18;

  // BY_HANDLE_FILE_INFORMATION as declared in fileapi.h: three FILETIME
  // (two DWORD each, 4-byte aligned), 52 bytes. Declaring them as C# long
  // inserts padding and shifts every field after Attributes.
  [StructLayout(LayoutKind.Sequential)]
  public struct BY_HANDLE_FILE_INFORMATION {
    public uint Attributes; public FILETIME Creation, Access, Write;
    public uint VolumeSerial, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct FILE_ID_INFO { public ulong VolumeSerial; public ulong IdLow; public ulong IdHigh; }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle handle, out BY_HANDLE_FILE_INFORMATION info);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out FILE_ID_INFO info, int size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateHardLinkW(string link, string existing, IntPtr security);

  static SafeFileHandle Open(string path, uint access, uint share) {
    return CreateFileW(@"\\?\" + path, access, share, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
  }

  static bool Info(string path, out BY_HANDLE_FILE_INFORMATION info) {
    info = default(BY_HANDLE_FILE_INFORMATION);
    using (var h = Open(path, FILE_READ_ATTRIBUTES, SHARE_READ | SHARE_WRITE | SHARE_DELETE)) {
      return !h.IsInvalid && GetFileInformationByHandle(h, out info);
    }
  }

  static string Format(BY_HANDLE_FILE_INFORMATION info) {
    return info.VolumeSerial.ToString("x8") + ":" + info.IndexHigh.ToString("x8") + info.IndexLow.ToString("x8");
  }

  /// Volume serial and 64-bit file index, e.g. "1a2b3c4d:000400000042044d". Null if absent.
  public static string Id(string path) {
    BY_HANDLE_FILE_INFORMATION info;
    return Info(path, out info) ? Format(info) : null;
  }

  /// The same identity read through FILE_ID_INFO (128-bit id), as fsutil prints it.
  public static string Id128(string path) {
    using (var h = Open(path, FILE_READ_ATTRIBUTES, SHARE_READ | SHARE_WRITE | SHARE_DELETE)) {
      FILE_ID_INFO info;
      if (h.IsInvalid || !GetFileInformationByHandleEx(h, FileIdInfo, out info, Marshal.SizeOf(typeof(FILE_ID_INFO)))) return null;
      return ((uint)info.VolumeSerial).ToString("x8") + ":" + info.IdHigh.ToString("x16") + info.IdLow.ToString("x16");
    }
  }

  /// Identity self-test: struct size, a file and its hard link share one
  /// identity, a distinct file does not, and both reading paths agree.
  public static string SelfTest(string dir, string outFile) {
    Directory.CreateDirectory(dir);
    string a = Path.Combine(dir, "id-a.tmp"), b = Path.Combine(dir, "id-b.tmp"), c = Path.Combine(dir, "id-c.tmp");
    foreach (var f in new[] { a, b, c }) if (File.Exists(f)) File.Delete(f);
    File.WriteAllText(a, "a"); File.WriteAllText(c, "c");
    if (!CreateHardLinkW(@"\\?\" + b, @"\\?\" + a, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error(), "selftest link");
    BY_HANDLE_FILE_INFORMATION ia, ib, ic;
    Info(a, out ia); Info(b, out ib); Info(c, out ic);
    string idA = Format(ia), idB = Format(ib), idC = Format(ic), wideA = Id128(a);
    string expectedWide = ia.VolumeSerial.ToString("x8") + ":" + "0000000000000000" + ia.IndexHigh.ToString("x8") + ia.IndexLow.ToString("x8");
    int size = Marshal.SizeOf(typeof(BY_HANDLE_FILE_INFORMATION));
    bool ok = size == 52 && idA == idB && idA != idC && ia.Links == 2 && ic.Links == 1 && wideA == expectedWide && ia.VolumeSerial != 0;
    var result = new Dictionary<string, object> {
      {"probe","win-identity"},{"result", ok ? "ok" : "mismatch"},{"structSize",size},{"file",idA},{"hardLink",idB},{"distinct",idC},
      {"links",(int)ia.Links},{"fileIdInfo",wideA ?? "null"},{"expectedFileIdInfo",expectedWide}
    };
    foreach (var f in new[] { a, b, c }) File.Delete(f);
    var json = Json(result);
    File.WriteAllText(outFile, json);
    if (!ok) throw new InvalidOperationException("identity self-test failed: " + json);
    return json;
  }

  static string Chain(string vault, string[] allowed) {
    var current = vault;
    var ids = new List<string>();
    BY_HANDLE_FILE_INFORMATION info;
    if (!Info(current, out info)) return null; ids.Add(Format(info));
    foreach (var segment in allowed) {
      current = Path.Combine(current, segment);
      // Opened with FILE_FLAG_OPEN_REPARSE_POINT: a junction is seen, never followed, and refused.
      if (!Info(current, out info)) return null;
      if ((info.Attributes & FILE_ATTRIBUTE_DIRECTORY) == 0 || (info.Attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) return null;
      ids.Add(Format(info));
    }
    return string.Join("/", ids);
  }

  static string Find(string vault, string name, string id) {
    for (int round = 0; round < 3; round++) {
      try {
        foreach (var file in Directory.EnumerateFiles(vault, "*", SearchOption.AllDirectories))
          if (Path.GetFileName(file) == name && Id(file) == id) return file.Substring(vault.Length + 1).Replace(Path.DirectorySeparatorChar, '/');
      } catch (Exception) { }
    }
    return null;
  }

  static string Escape(string s) {
    var sb = new StringBuilder();
    foreach (var ch in s) {
      if (ch == '"' || ch == '\\') sb.Append('\\').Append(ch);
      else if (ch < 0x20 || ch > 0x7e) sb.Append("\\u").Append(((int)ch).ToString("x4"));
      else sb.Append(ch);
    }
    return "\"" + sb + "\"";
  }

  static string Json(Dictionary<string, object> d) {
    var parts = new List<string>();
    foreach (var kv in d) {
      string v;
      if (kv.Value is string) v = Escape((string)kv.Value);
      else if (kv.Value is bool) v = (bool)kv.Value ? "true" : "false";
      else if (kv.Value is Dictionary<string, int>) {
        var inner = new List<string>();
        foreach (var e in (Dictionary<string, int>)kv.Value) inner.Add(Escape(e.Key) + ":" + e.Value);
        v = "{" + string.Join(",", inner) + "}";
      } else if (kv.Value is List<string>) {
        var inner = new List<string>();
        foreach (var e in (List<string>)kv.Value) inner.Add(Escape(e));
        v = "[" + string.Join(",", inner) + "]";
      } else v = Convert.ToString(kv.Value, System.Globalization.CultureInfo.InvariantCulture);
      parts.Add(Escape(kv.Key) + ":" + v);
    }
    return "{" + string.Join(",", parts) + "}";
  }

  static void Count(Dictionary<string, int> d, string key) { int n; d.TryGetValue(key, out n); d[key] = n + 1; }
  static long Now() { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }

  public static SafeFileHandle HoldOpen(string path, bool shareDelete) {
    var h = Open(Path.GetFullPath(path), GENERIC_READ, shareDelete ? (SHARE_READ | SHARE_WRITE | SHARE_DELETE) : (SHARE_READ | SHARE_WRITE));
    if (h.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "hold");
    return h;
  }

  const string UNICODE = "Caf\u00e9-\u03a9mega-\u00f1"; // same as creator.mjs

  /// hold: none | perop | perop-sharedelete | persistent | perop-chain; names: ascii | unicode
  public static string Run(string vault, string allowedRel, string stageDir, int count, string hold, string names, string tag, string outFile) {
    if (count < 1 || count > 20000) throw new ArgumentOutOfRangeException("count");
    vault = Path.GetFullPath(vault);
    var allowed = allowedRel.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
    var allowedDir = Path.Combine(vault, Path.Combine(allowed));
    Directory.CreateDirectory(stageDir);
    uint share = hold == "perop-sharedelete" ? (SHARE_READ | SHARE_WRITE | SHARE_DELETE) : (SHARE_READ | SHARE_WRITE);
    var linkErrors = new Dictionary<string, int>();
    var byForm = new Dictionary<string, int>();
    var examples = new List<string>();
    int attempts = 0, refused = 0, created = 0, inPlace = 0, absent = 0, locatedInside = 0, locatedOutside = 0, unlocated = 0, chainChanged = 0, undetected = 0, holdRefused = 0;
    SafeFileHandle persistent = null;
    if (hold == "persistent") {
      // The racer is already running: retry until the directory is in place.
      var until = DateTime.UtcNow.AddSeconds(10);
      for (;;) {
        persistent = Open(allowedDir, GENERIC_READ, share);
        if (!persistent.IsInvalid) break;
        if (DateTime.UtcNow > until) throw new Win32Exception(Marshal.GetLastWin32Error(), "persistent hold");
        Thread.Sleep(1);
      }
    }
    long windowStart = Now();
    for (int i = 0; i < count; i++) {
      attempts++;
      string form = "ascii", name = "note-" + tag + "-" + i + ".md";
      if (names == "unicode") {
        form = i % 2 == 0 ? "NFC" : "NFD";
        name = "note-" + tag + "-" + i + "-" + form + "-" + UNICODE.Normalize(form == "NFC" ? NormalizationForm.FormC : NormalizationForm.FormD) + ".md";
      }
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
        Count(byForm, form);
        bool changed = Chain(vault, allowed) != before;
        if (changed) chainChanged++;
        if (Id(target) == stageId) inPlace++;
        else {
          absent++;
          if (!changed) undetected++;
          var where = Find(vault, name, stageId);
          if (where == null) unlocated++;
          else if (where == allowedRel + "/" + name) locatedInside++;
          else locatedOutside++;
          if (examples.Count < 5) examples.Add(where ?? "unlocated");
        }
      } finally {
        foreach (var h in held) h.Dispose();
        try { File.Delete(stage); } catch (Exception) { }
      }
    }
    long windowEnd = Now();
    if (persistent != null) persistent.Dispose();
    var result = new Dictionary<string, object> {
      {"role","creator"},{"platform","win32"},{"hold",hold},{"allowed",allowedRel},{"names",names},{"attempts",attempts},
      {"refusedBeforeLink",refused},{"holdRefused",holdRefused},{"stageErrors",new Dictionary<string, int>()},{"linkErrors",linkErrors},
      {"created",created},{"createdByForm",byForm},{"checkInPlace",inPlace},{"checkAbsentOrDifferent",absent},
      {"checkLocatedInside",locatedInside},{"checkLocatedOutside",locatedOutside},{"checkUnlocated",unlocated},
      {"chainChanged",chainChanged},{"absentWithoutChainChange",undetected},{"examples",examples},
      {"windowStartMs",windowStart},{"windowEndMs",windowEnd},{"elapsedMs",windowEnd - windowStart}
    };
    var json = Json(result);
    File.WriteAllText(outFile, json);
    return json;
  }

  // ---------------------------------------------------------------- observer
  // Independent observer: the NTFS change journal (USN). NTFS appends one
  // record per change, in the order it commits them, with the identity of the
  // file and of its parent directory. Replaying the directory renames and
  // creations from the journal tells, for every note, where its directory was
  // when the note was created, for the whole run, round trips included. It
  // reads what the kernel recorded; it does not use the creator's checks.
  // Limit: NTFS writes the hard-link record when the creator closes the
  // file, a few microseconds after the link. A move of the directory in that
  // gap is replayed before the note, so a witness can count a note created
  // just before a move as outside (overstatement). With a handle held from
  // before the link until after the close, no move can fall in that gap.
  // Without administrator rights the read returns no names; identities and
  // parents are enough here.
  const uint FSCTL_QUERY_USN_JOURNAL = 0x000900f4, FSCTL_CREATE_USN_JOURNAL = 0x000900e7;
  const uint FSCTL_READ_USN_JOURNAL = 0x000900bb, FSCTL_READ_UNPRIVILEGED_USN_JOURNAL = 0x000903ab;
  const uint GENERIC_WRITE = 0x40000000;
  const uint USN_FILE_CREATE = 0x100, USN_FILE_DELETE = 0x200, USN_RENAME_NEW_NAME = 0x2000, USN_HARD_LINK_CHANGE = 0x10000;

  [StructLayout(LayoutKind.Sequential)]
  struct USN_JOURNAL_DATA { public ulong JournalId; public long FirstUsn, NextUsn, LowestValidUsn, MaxUsn; public ulong MaximumSize, AllocationDelta; }
  [StructLayout(LayoutKind.Sequential)]
  struct CREATE_USN_JOURNAL_DATA { public ulong MaximumSize, AllocationDelta; }
  [StructLayout(LayoutKind.Sequential)]
  struct READ_USN_JOURNAL_DATA { public long StartUsn; public uint ReasonMask, ReturnOnlyOnClose; public ulong Timeout, BytesToWaitFor, JournalId; }

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(SafeFileHandle h, uint code, IntPtr inBuf, int inSize, out USN_JOURNAL_DATA outBuf, int outSize, out int returned, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(SafeFileHandle h, uint code, ref CREATE_USN_JOURNAL_DATA inBuf, int inSize, IntPtr outBuf, int outSize, out int returned, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(SafeFileHandle h, uint code, ref READ_USN_JOURNAL_DATA inBuf, int inSize, byte[] outBuf, int outSize, out int returned, IntPtr overlapped);

  static SafeFileHandle Volume(string vault, bool write) {
    var root = Path.GetPathRoot(Path.GetFullPath(vault)).TrimEnd('\\');
    // Creating a journal needs a volume handle (administrator rights).
    // Querying and reading work on a handle to the volume's root directory,
    // with the unprivileged read when the process is not elevated.
    if (write) return CreateFileW(@"\\.\" + root, GENERIC_READ | GENERIC_WRITE, SHARE_READ | SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
    return CreateFileW(@"\\?\" + root + @"\", FILE_READ_ATTRIBUTES, SHARE_READ | SHARE_WRITE | SHARE_DELETE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
  }

  static USN_JOURNAL_DATA Journal(string vault) {
    int returned; USN_JOURNAL_DATA data;
    int size = Marshal.SizeOf(typeof(USN_JOURNAL_DATA));
    using (var h = Volume(vault, false)) {
      if (!h.IsInvalid && DeviceIoControl(h, FSCTL_QUERY_USN_JOURNAL, IntPtr.Zero, 0, out data, size, out returned, IntPtr.Zero)) return data;
    }
    // No active journal on this volume (hosted runners): create one (administrator rights).
    using (var h = Volume(vault, true)) {
      if (h.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "open volume");
      var create = new CREATE_USN_JOURNAL_DATA { MaximumSize = 512UL << 20, AllocationDelta = 16UL << 20 };
      if (!DeviceIoControl(h, FSCTL_CREATE_USN_JOURNAL, ref create, Marshal.SizeOf(typeof(CREATE_USN_JOURNAL_DATA)), IntPtr.Zero, 0, out returned, IntPtr.Zero))
        throw new Win32Exception(Marshal.GetLastWin32Error(), "create USN journal");
      if (!DeviceIoControl(h, FSCTL_QUERY_USN_JOURNAL, IntPtr.Zero, 0, out data, size, out returned, IntPtr.Zero))
        throw new Win32Exception(Marshal.GetLastWin32Error(), "query USN journal");
      return data;
    }
  }

  static ulong Frn(string path) {
    BY_HANDLE_FILE_INFORMATION info;
    if (!Info(path, out info)) throw new IOException("cannot read identity of " + path);
    return ((ulong)info.IndexHigh << 32) | info.IndexLow;
  }

  /// Before the racer starts: journal position and identities of the vault,
  /// vault/Out and every directory of the allowed chain.
  public static string ObserverStart(string vault, string allowedRel) {
    vault = Path.GetFullPath(vault);
    var journal = Journal(vault);
    var parts = new List<string> { journal.JournalId.ToString(), journal.NextUsn.ToString(), Frn(vault).ToString(), Frn(Path.Combine(vault, "Out")).ToString() };
    var current = vault;
    foreach (var segment in allowedRel.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries)) {
      current = Path.Combine(current, segment);
      parts.Add(Frn(current).ToString());
    }
    return string.Join("|", parts);
  }

  struct Entry { public ulong Parent; public string Name; }

  static string Resolve(Dictionary<ulong, Entry> dirs, ulong vaultFrn, ulong frn) {
    var segments = new List<string>();
    for (int depth = 0; depth < 16; depth++) {
      if (frn == vaultFrn) { segments.Reverse(); return string.Join("/", segments); }
      Entry e;
      if (!dirs.TryGetValue(frn, out e)) return null;
      segments.Add(e.Name);
      frn = e.Parent;
    }
    return null;
  }

  /// After the racer stopped: replay the journal from the start position.
  public static string ObserverFinish(string token, string vault, string allowedRel, string prefix, string outFile) {
    vault = Path.GetFullPath(vault);
    var t = token.Split('|');
    ulong journalId = ulong.Parse(t[0]); long usn = long.Parse(t[1]);
    ulong vaultFrn = ulong.Parse(t[2]), outFrn = ulong.Parse(t[3]);
    var segments = allowedRel.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
    var chainPaths = new List<string>();
    var dirs = new Dictionary<ulong, Entry>();
    dirs[outFrn] = new Entry { Parent = vaultFrn, Name = "Out" };
    var chain = new HashSet<ulong>();
    ulong parent = vaultFrn; string path = "";
    for (int i = 0; i < segments.Length; i++) {
      var frn = ulong.Parse(t[4 + i]);
      dirs[frn] = new Entry { Parent = parent, Name = segments[i] };
      chain.Add(frn);
      path = path == "" ? segments[i] : path + "/" + segments[i];
      chainPaths.Add(path);
      parent = frn;
    }
    int records = 0, unsupported = 0, observed = 0, inside = 0, outside = 0, ambiguous = 0, chainMoves = 0, recreated = 0;
    bool overflow = false; string readMode = "privileged";
    var seen = new HashSet<ulong>();
    var outsideExamples = new List<string>();
    var end = Journal(vault);
    if (end.JournalId != journalId || end.FirstUsn > usn) overflow = true;
    var buffer = new byte[1 << 20];
    using (var h = Volume(vault, false)) {
      if (h.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "open volume");
      while (!overflow && usn < end.NextUsn) {
        var read = new READ_USN_JOURNAL_DATA { StartUsn = usn, ReasonMask = 0xffffffff, JournalId = journalId };
        int returned;
        uint code = readMode == "privileged" ? FSCTL_READ_USN_JOURNAL : FSCTL_READ_UNPRIVILEGED_USN_JOURNAL;
        if (!DeviceIoControl(h, code, ref read, Marshal.SizeOf(typeof(READ_USN_JOURNAL_DATA)), buffer, buffer.Length, out returned, IntPtr.Zero)) {
          int error = Marshal.GetLastWin32Error();
          if (error == 5 && readMode == "privileged") { readMode = "unprivileged"; continue; }
          if (error == 1181) { overflow = true; break; } // ERROR_JOURNAL_ENTRY_DELETED: records lost
          throw new Win32Exception(error, "read USN journal");
        }
        if (returned <= 8) break;
        long next = BitConverter.ToInt64(buffer, 0);
        for (int offset = 8; offset < returned; ) {
          int length = BitConverter.ToInt32(buffer, offset);
          if (length <= 0) break;
          records++;
          if (BitConverter.ToUInt16(buffer, offset + 4) != 2) { unsupported++; offset += length; continue; }
          ulong file = BitConverter.ToUInt64(buffer, offset + 8), dir = BitConverter.ToUInt64(buffer, offset + 16);
          long recordUsn = BitConverter.ToInt64(buffer, offset + 24);
          uint reason = BitConverter.ToUInt32(buffer, offset + 40), attributes = BitConverter.ToUInt32(buffer, offset + 52);
          string name = Encoding.Unicode.GetString(buffer, offset + BitConverter.ToUInt16(buffer, offset + 58), BitConverter.ToUInt16(buffer, offset + 56));
          offset += length;
          if (recordUsn >= end.NextUsn) continue;
          // The unprivileged read returns no names: a moved directory then keeps
          // its last known name (the racer never renames the leaf itself).
          if ((reason & USN_RENAME_NEW_NAME) != 0 && dirs.ContainsKey(file)) {
            dirs[file] = new Entry { Parent = dir, Name = name == "" ? dirs[file].Name : name };
            if (chain.Contains(file)) chainMoves++;
            continue;
          }
          bool isDir = (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0, isLink = (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
          if ((reason & USN_FILE_CREATE) != 0 && isDir && !isLink && !dirs.ContainsKey(file)) {
            // A chain directory deleted and created again: follow the new one.
            var at = Resolve(dirs, vaultFrn, dir);
            string full = null;
            if (at != null && name != "") full = at == "" ? name : at + "/" + name;
            if (at != null && name == "") {
              // Without names, the only chain segment expected under that parent.
              var candidates = chainPaths.FindAll(c => (c.Contains("/") ? c.Substring(0, c.LastIndexOf('/')) : "") == at);
              if (candidates.Count == 1) full = candidates[0];
            }
            if (full != null && chainPaths.Contains(full)) { dirs[file] = new Entry { Parent = dir, Name = full.Substring(full.LastIndexOf('/') + 1) }; chain.Add(file); recreated++; }
            continue;
          }
          // A note: a file whose first name in a chain directory appears
          // (created or hard-linked). Identified by file identity, because the
          // unprivileged read returns no names. The seed predates the start.
          if (isDir || !chain.Contains(dir) || (reason & (USN_FILE_CREATE | USN_HARD_LINK_CHANGE)) == 0 || (reason & USN_FILE_DELETE) != 0) continue;
          if (name != "" && !name.StartsWith(prefix)) continue;
          if (seen.Contains(file)) continue;
          seen.Add(file);
          observed++;
          var where = Resolve(dirs, vaultFrn, dir);
          if (where == null) ambiguous++;
          else if (where == allowedRel) inside++;
          else { outside++; if (outsideExamples.Count < 5) outsideExamples.Add(where + "/" + (name == "" ? "(name not returned)" : name)); }
        }
        usn = next;
      }
    }
    var result = new Dictionary<string, object> {
      {"role","observer"},{"source","usn-journal"},{"readMode",readMode},{"allowed",allowedRel},{"overflow",overflow},{"records",records},
      {"unsupportedRecords",unsupported},{"observedCreations",observed},{"createdInside",inside},{"createdOutside",outside},
      {"ambiguous",ambiguous},{"chainMoves",chainMoves},{"chainRecreated",recreated},{"outsideExamples",outsideExamples}
    };
    var json = Json(result);
    File.WriteAllText(outFile, json);
    return json;
  }
}
