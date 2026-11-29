import { createHash } from "node:crypto";

const files = {
  "Ready.md": "# Readiness target\n",
  "Probe.md": "[[Ready]]\n",
  "Listing/Visible.md": "# Visible\n",
  "Listing/Notes/Child.md": "# Child\n",
  "Listing/Attachments/card.txt": "Synthetic attachment\n",
};
const bases = [];
const directories = ["Listing/Empty", "Listing/.Hidden"];
const listDirectory = "Listing";

export const listDirectoriesProbe = {
  corpusId: "list-directories-v1",
  corpusDigest: createHash("sha256").update(JSON.stringify({ files, bases, directories, listDirectory })).digest("hex"),
  files, bases, directories, listDirectory,
};
