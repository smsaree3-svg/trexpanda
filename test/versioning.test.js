// Versions: package.json is the only place the version is written, release
// tags must match it, installers carry it, and RELEASES.md lists it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const pkg = JSON.parse(read('package.json'));
// In a hand-run build, build.yml sets "<ver>-test.<run>" before the tests run.
assert.match(pkg.version, /^\d+\.\d+\.\d+(-test\.\d+)?$/, 'package.json version is X.Y.Z (or X.Y.Z-test.N in a test build)');
const ver = pkg.version.replace(/-test\.\d+$/, '');

const build = read('.github/workflows/build.yml');
assert.ok(!/npm version[^\n]*GITHUB_REF_NAME/.test(build), 'release version must not be taken from the tag');
assert.ok(/does not match package\.json version/.test(build), 'tag builds check the tag against package.json');
assert.ok(/-test\.\$\{GITHUB_RUN_NUMBER\}/.test(build), 'test builds get <ver>-test.<run>');
assert.ok(build.includes('release/Trexpanda-Setup-${{ steps.ver.outputs.version }}.exe'), 'versioned installer is published');
assert.ok(build.includes('release/Trexpanda-Setup.exe'), 'fixed installer name stays for the website link');
assert.ok(build.includes('tag_name: test-${{ steps.ver.outputs.version }}'), 'test draft tag carries the version');
// Hand-run release (no tag push needed): main only, never reuses a number,
// publishes v<package.json version>, and skips the test-build draft steps.
assert.ok(/inputs:\s*\n\s*release:\s*\n[^\n]*\n\s*type: boolean\s*\n\s*default: false/.test(build), 'release input, off by default');
assert.ok(build.includes("inputs.release && github.ref == 'refs/heads/main'"), 'hand-run release only from main');
assert.ok(/Release from main only/.test(build), 'release from a branch fails loudly');
assert.ok(/git ls-remote --exit-code --tags origin "refs\/tags\/v\$VER"/.test(build), 'refuses a version that was already released');
assert.ok(build.includes('TAG="v$VER"') && build.includes('tag_name: ${{ steps.ver.outputs.tag }}'), 'publishes v<version>');
assert.ok(build.includes("if: ${{ env.TREX_RELEASE == 'true' }}"), 'publish step runs for releases');
assert.ok(build.includes("if: ${{ env.TREX_RELEASE != 'true' && matrix.platform == 'win' }}"), 'no test draft for a release');

const log = read('RELEASES.md');
assert.ok(log.includes(`| ${ver} |`), `RELEASES.md has a line for ${ver}`);

const guide = read('CLAUDE.md');
assert.ok(guide.includes('## Versions'), 'CLAUDE.md has the Versions rules');
assert.ok(guide.includes('VERSION lives only in `package.json`'), 'CLAUDE.md says where VERSION lives');

console.log('versioning: ok (' + ver + ')');

// Windows shows package.json "description" as the app name in the install
// prompt (User Account Control), so it must stay just the product name.
assert.strictEqual(pkg.description, 'Trexpanda', 'description is just "Trexpanda" (shown in the Windows install prompt)');
console.log('versioning: install prompt name ok');
