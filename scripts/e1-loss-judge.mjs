// Judge inputs contain only the promised ordered contributions, admissible names
// and actual visible files. Fault family, loss switch, clocks and product alerts
// are deliberately outside this interface.
export function lostSave({ names, lines }, read) {
  return !names.some(name => {
    const bytes = read(name);
    if (!bytes) return false;
    let matched = 0;
    for (const line of bytes.toString("utf8").split("\n")) {
      if (line === lines[matched] && ++matched === lines.length) return true;
    }
    return false;
  });
}
