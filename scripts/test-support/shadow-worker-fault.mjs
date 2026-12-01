if (process.env.SHADOW_TEST_FAULT === "crash") process.exit(70);
setInterval(() => {}, 1_000);
process.on("disconnect", () => process.exit());
