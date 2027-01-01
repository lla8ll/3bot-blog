// Credential-free CI wrapper. Pin and guard the exact Bubblewrap implementation.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createRequire } = require("node:module");
const req = createRequire(path.join(__dirname, "node_modules/@bubblewrap/cli/package.json"));
assert.equal(req("./package.json").version, "1.28.1");
assert.equal(req("@bubblewrap/core/package.json").version, "1.28.1");
const core = req("@bubblewrap/core");
const deny = async () => { throw new Error("3BOT policy: built-in SDK/JDK download and extraction disabled"); };
for (const name of ["unzipFile", "untar"]) {
  assert.equal(typeof core.util[name], "function");
  Object.defineProperty(core.util, name, { value: deny, writable: false, configurable: false });
}
const installers = ["JdkInstaller", "AndroidSdkToolsInstaller"].map(name => {
  const klass = req("./dist/lib/" + name)[name];
  assert.equal(typeof klass.prototype.install, "function");
  Object.defineProperty(klass.prototype, "install", { value: deny, writable: false, configurable: false });
  return klass;
});
async function main() {
  if (process.argv[2] === "--self-test") {
    for (const installer of installers) {
      const prompt = new Proxy({}, { get() { throw new Error("unexpected installer access"); } });
      await assert.rejects(new installer(process, prompt).install("/not-used"), /3BOT policy/);
    }
    for (const name of ["unzipFile", "untar"]) {
      await assert.rejects(core.util[name]("/not-used", "/not-used"), /3BOT policy/);
    }
    console.log("4 extraction and installer fail-closed checks passed");
    return;
  }
  assert.ok(["update", "build"].includes(process.argv[2]), "unsupported CI command");
  if (process.argv[2] === "build") {
    assert.deepEqual(process.argv.slice(2), ["build", "--skipSigning", "--skipPwaValidation"], "unsigned build only");
  }

  const config = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".bubblewrap/config.json"), "utf8"));
  assert.equal(fs.realpathSync(config.jdkPath), fs.realpathSync(process.env.JAVA_HOME));
  assert.equal(fs.realpathSync(config.androidSdkPath), fs.realpathSync(process.env.ANDROID_HOME));
  for (const file of ["bin/java", "bin/javac"]) fs.accessSync(path.join(config.jdkPath, file), fs.constants.X_OK);
  fs.accessSync(path.join(config.androidSdkPath, "tools/bin/sdkmanager"), fs.constants.X_OK);
  process.argv[1] = req.resolve("./bin/bubblewrap.js");
  req("./bin/bubblewrap.js");
}
main().catch(err => { console.error(err.message); process.exitCode = 1; });
