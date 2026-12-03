import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

const workflows = process.argv[2] ?? '.github/workflows';
const action = './.github/actions/npm-ci';
// Match npm ci and npm's ci aliases, including global options such as --prefix.
const rawInstall = /\bnpm(?:\.cmd|\.exe)?['"]?\s+(?:--[\w-]+(?:=(?:"[^"]*"|'[^']*'|[^\s;&|]+)|[ \t]+(?:"[^"]*"|'[^']*'|[^\s;&|]+))?\s+)*['"]?(?:ci|clean-install|ic|install-clean|isntall-clean)['"]?(?=$|[\s;&|()])/i;
const files = readdirSync(workflows).filter((file) => /\.ya?ml$/.test(file)).sort();

if (files.length === 0) {
  throw new Error('No workflow files found in ' + workflows);
}

let violations = 0;
for (const file of files) {
  const workflow = parse(readFileSync(join(workflows, file), 'utf8'));
  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    // The npm cache only pays off in jobs that install dependencies.
    const installs = (job.steps ?? []).some((step) => step.uses === action);
    for (const [index, step] of (job.steps ?? []).entries()) {
      const location = [file, jobId, step.name ?? ('step ' + (index + 1))].join(': ');
      const run = step.run?.replace(/(?:\\|\x60)\r?\n/g, '').replace(/^[ \t]*#.*$/gm, '');
      if (run && rawInstall.test(run)) {
        console.error(location + ': use ' + action + ' for locked installs');
        violations++;
      }
      if (installs && /^actions\/setup-node@/.test(step.uses ?? '') && step.with?.cache !== 'npm') {
        console.error(location + ': set cache: npm on actions/setup-node');
        violations++;
      }
    }
  }
}

if (violations > 0) {
  console.error('Found ' + violations + ' npm workflow policy violations.');
  process.exitCode = 1;
} else {
  console.log('Checked npm installs and caching in ' + files.length + ' workflows.');
}
