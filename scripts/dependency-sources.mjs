import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function verifyArchives(archives) {
  if (!archives.length) throw new Error("Empty vendor inventory");
  for (const item of archives) {
    if (!item.upstreamMatch || !item.lockMatch || !/^[0-9a-f]{40}$/.test(item.commit) || !item.repository) {
      throw new Error("Check vendor provenance or integrity: " + item.file);
    }
  }
}

// These are the supported deployment inputs, not development services.
// Fail on changes so a new build stage cannot silently escape review.
export function deploymentImages(dockerfile, compose) {
  const stages = dockerfile.split("\n").filter(line => /^\s*FROM\s/i.test(line))
    .map(line => line.trim().split(/\s+/)[1]);
  const images = compose.split("\n").filter(line => /^\s*image:/.test(line)).map(line => line.trim());
  if (stages.length !== 3 || stages[1] !== "base" || stages[0] !== stages[2] ||
      !/^node:[\w.-]+$/.test(stages[0]) || images.length !== 1 ||
      images[0] !== 'image: postgres:${PG_VERSION:-16}-alpine') {
    throw new Error("Review deployment images after Dockerfile or Compose change");
  }
  return [stages[0], "postgres:16-alpine", "postgres:18-alpine"];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = file => readFileSync(file, "utf8");
  verifyArchives(JSON.parse(read(process.argv[2])).archives);
  const images = deploymentImages(read("Dockerfile"), read("deploy/postgres/docker-compose.yml"));
  for (const image of images) {
    if (!process.argv.includes("--resolve")) {
      console.log(image);
      continue;
    }
    const digest = execFileSync("docker", [
      "buildx", "imagetools", "inspect", image, "--format", "{{.Manifest.Digest}}",
    ], { encoding: "utf8", timeout: 60000 }).trim();
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error("Missing digest for " + image);
    console.log(image + "@" + digest);
  }
}
