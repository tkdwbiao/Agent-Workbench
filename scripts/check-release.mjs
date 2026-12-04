// Validate before expensive release builds; this never publishes or creates tags.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function validateReleaseTag(tag, version) {
  const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  if (!semver.test(version) || tag !== `v${version}`) {
    throw new Error(`发布 tag 必须与 package.json 版本一致：v${version}`);
  }
  return version;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(validateReleaseTag(process.env.RELEASE_TAG, version));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
