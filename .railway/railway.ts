import { defineRailway, github, project, service, volume } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "medo-backend";
export default defineRailway(() => {
  // The CRM database (SQLite) lives on this volume at /data: it must stay attached.
  const data = volume("medo-backend-volume", { sizeMB: 10000, region: "europe-west4-drams3a" });
  const medoBackend = service("medo-backend", {
    source: github("Mohamedabdelaal01/medo-backend", { branch: "main", checkSuites: false }),
    build: { builder: "NIXPACKS" },
    start: "node server.js",
    replicas: { "europe-west4-drams3a": 1 },
    volumeMounts: { "/data": data },
  });

  return project("marvelous-peace", {
    variables: { managed: false },
    resources: [medoBackend, data],
  });
});
