// A test that imports modules which read the configuration at load (live mode needs OBSIDIAN_API_KEY) borrows a
// hermetic key for that import only. The returned function puts the variable back exactly as it was: removed if it was
// absent, its original value otherwise, even empty.
export function hermeticApiKey(value) {
  const had = Object.hasOwn(process.env, "OBSIDIAN_API_KEY");
  const saved = process.env.OBSIDIAN_API_KEY;
  if (!saved) process.env.OBSIDIAN_API_KEY = value;
  return () => {
    if (had) process.env.OBSIDIAN_API_KEY = saved;
    else delete process.env.OBSIDIAN_API_KEY;
  };
}
