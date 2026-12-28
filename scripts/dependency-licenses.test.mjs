import assert from "node:assert/strict";
import test from "node:test";
import { checkLicenses } from "./dependency-licenses.mjs";

function inventory(license = "MIT") {
  return {
    counts: { all: 3, prod: 1, runtime: 1, web: 2, shipped: 2 },
    packages: [
      { id: "shared@1", all: true, prod: true, runtime: true, web: true, license: "ISC" },
      { id: "@example/web@2", all: true, prod: false, runtime: false, web: true, license },
      { id: "tool@3", all: true, prod: false, runtime: false, web: false, license: "UNKNOWN" },
    ],
  };
}

test("include web-only dev dependencies, count shared once, leave build tools in the list", () => {
  assert.deepEqual(checkLicenses(inventory(), []), { shipped: 2, exceptions: 0 });
  assert.throws(() => checkLicenses(inventory("GPL-3.0-only"), []), /@example\/web@2/);
  const runtime = inventory();
  runtime.packages[0].web = false;
  runtime.counts.web--;
  runtime.packages[0].license = "OFL-1.1";
  assert.throws(() => checkLicenses(runtime, []), /shared@1/);
});

test("common permitted licenses and grouped choices", () => {
  for (const license of ["MIT", "MIT-0", "Apache-2.0", "0BSD", "BSD-2-Clause", "BSD-3-Clause", "ISC",
    "(GPL-3.0-only OR MIT) AND ISC", "MIT OR ISC AND GPL-3.0-only"]) {
    checkLicenses(inventory(license), []);
  }
  for (const license of ["(MIT OR ISC) AND GPL-3.0-only", "MIT OR", "MIT OR (", "MIT ISC",
    "(MIT", "MIT)", "MIT WITH Example", "MIT OR ISC AND", "MIT OR OR ISC", "UNKNOWN OR MIT", "UNKNOWN", null, " "]) {
    assert.throws(() => checkLicenses(inventory(license), []));
  }
});

test("require complete and nonempty evidence", () => {
  for (const mutate of [
    report => { report.packages = []; },
    report => { report.counts.shipped++; },
    report => { report.packages[1].all = false; report.counts.all--; },
    report => { report.packages[1].id = "shared@1"; },
    report => { delete report.packages[1].web; },
    report => { report.packages.forEach(p => { p.web = false; }); report.counts.web = 0; },
  ]) {
    const report = inventory();
    mutate(report);
    assert.throws(() => checkLicenses(report, []));
  }
});

test("scope exceptions to an approved exact package version and license", () => {
  const approval = { id: "@example/web@2", license: "OFL-1.1", reason: "Font only", approvedBy: "PO" };
  const report = inventory(approval.license);
  assert.equal(checkLicenses(report, [approval]).exceptions, 1);
  for (const patch of [{ id: "@example/web@1" }, { license: "MIT" }, { reason: " " }, { approvedBy: "" }]) {
    assert.throws(() => checkLicenses(report, [{ ...approval, ...patch }]));
  }
  assert.throws(() => checkLicenses(report, [approval, approval]), /duplicate/);
  assert.throws(() => checkLicenses(inventory(), [approval]), /unused/);
  assert.throws(() => checkLicenses(inventory("UNKNOWN"), [{ ...approval, license: "UNKNOWN" }]), /unsupported/);
});

test("reject unknown identifiers and unsupported SPDX terms even in choices or approvals", () => {
  for (const license of [
    "NotARealLicense OR MIT", "MIT OR ORR", "Unspecified", "MIT OR LicenseRef-custom",
    "DocumentRef-a:LicenseRef-b", "MIT OR GPL-2.0-only WITH Classpath-exception-2.0", "MIT+",
  ]) {
    const exception = { id: "@example/web@2", license, reason: "Example", approvedBy: "PO" };
    assert.throws(() => checkLicenses(inventory(license), []), /unsupported/);
    assert.throws(() => checkLicenses(inventory(license), [exception]), /unsupported/);
  }
});
