# Bidwright on Kubernetes

Each release is published as one OCI artifact, `ghcr.io/braedonsaunders/bidwright-deploy:1.0.<run>`: these files
plus the exact digests of the three images. The cluster pulls it; nothing outside needs access to the cluster.

| Part | Copies | Why |
|---|---|---|
| `web` | 3 | Pages |
| `api` | 3 | All requests. Passes AI requests on to `agents` |
| `agents` | 1 | Owns AI runs, reviews, CLI sign-ins and model jobs, which live in one process |
| `worker` | 2 | Queue jobs |
| `migrate` | Job | Runs first; if it fails, the app doesn't change |

`web` and `api` add a new copy before taking an old one away. `agents` finishes its runs first, for up to an hour.
See `apps/api/src/services/api-tier.ts`.

**You provide, in one namespace:** PostgreSQL with pgvector, Redis (`noeviction`), an ingress to `web` (`/`,
`/api/proxy`) and `api` (`/api`), two volume claims (`data`, shared by all pods, and `agent-home`), a Secret and a
ConfigMap, both named `bidwright`:

- Secret: `DATABASE_URL`, `REDIS_URL`, `INTEGRATIONS_ENCRYPTION_KEY`, `INTEGRATIONS_ENCRYPTION_KEY_PROBE`
- ConfigMap: `NEXT_PUBLIC_API_BASE_URL`, `BIDWRIGHT_MODE=server`, `BIDWRIGHT_MULTITENANT=true`, `EMBEDDING_*`

Apply `migrate`, wait for the Job, then apply `app`. With Flux: one OCIRepository and two Kustomizations, where
`app` has `dependsOn: migrate`. To go back a release, pin the OCIRepository to the earlier tag.

`agents` runs with unconfined seccomp and AppArmor profiles, so the namespace must allow that (Pod Security level
`privileged`). It needs no added capabilities. Ubuntu 23.10 and later also restrict user namespaces for unconfined
programs: load this profile on the nodes and set it as the container's `Localhost` AppArmor profile.

```
abi <abi/4.0>,
include <tunables/global>
profile ai-sandbox-host flags=(unconfined) {
  userns,
}
```
