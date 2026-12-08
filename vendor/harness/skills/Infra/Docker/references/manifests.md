# Manifests that survive production

## The minimum a Deployment needs

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  labels: {app.kubernetes.io/name: api, app.kubernetes.io/instance: api-prod}
spec:
  replicas: 2
  selector:
    matchLabels: {app.kubernetes.io/name: api}
  template:
    metadata:
      labels: {app.kubernetes.io/name: api}
    spec:
      securityContext:            # pod-level, inherited
        runAsNonRoot: true
        runAsUser: 10001
        fsGroup: 10001
        seccompProfile: {type: RuntimeDefault}
      containers:
        - name: api
          image: ghcr.io/acme/api@sha256:...   # digest, not :latest
          ports: [{containerPort: 8080, name: http}]
          envFrom:
            - configMapRef: {name: api-config}
            - secretRef: {name: api-secrets}
          resources:
            requests: {cpu: 100m, memory: 128Mi}
            limits:   {cpu: 500m, memory: 512Mi}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: {drop: ["ALL"]}
          readinessProbe:
            httpGet: {path: /healthz, port: http}
            periodSeconds: 5
          livenessProbe:
            httpGet: {path: /livez, port: http}
            initialDelaySeconds: 15
            periodSeconds: 20
            failureThreshold: 3
          startupProbe:                  # protects slow boots from liveness kills
            httpGet: {path: /livez, port: http}
            failureThreshold: 30
            periodSeconds: 2
```

## Why each field is there

- **Requests vs limits.** Requests drive scheduling; limits drive throttling and OOM. If you only set limits, the scheduler has no idea what the pod needs and packs nodes badly. If you only set requests, one runaway pod can starve a node. Set both, and keep memory limit close to the request (1.2–2×) so OOM is predictable rather than surprising.
- **Three probes, not one.** `startupProbe` covers slow initialization, `readinessProbe` controls traffic, `livenessProbe` restarts dead processes. Without a startup probe, a 40-second boot gets killed by liveness and the pod enters CrashLoopBackOff — the classic "works in Docker, crashloops in k8s" case.
- **Digest pinning.** `:latest` makes rollbacks meaningless and lets a pull happen at an unpredictable time. A digest plus an immutable tag (e.g. `:1.4.2` and `@sha256:...`) is reproducible.
- **Non-root and read-only rootfs.** Most images do not need to write to their own filesystem. When they do, mount an `emptyDir` at the specific path rather than disabling the hardening globally.
- **Labels.** Use the `app.kubernetes.io/*` set. Services, NetworkPolicies, and monitoring all select on labels; inconsistent labels are why "the Service has no endpoints".

## Supporting objects

- **Service**: `selector` must match the pod template labels exactly. `kubectl get endpoints <svc>` showing `<none>` is almost always a selector typo.
- **ConfigMap/Secret**: one object per concern (`api-config`, `api-secrets`), not one giant blob. Secrets in production come from an external store (SOPS, External Secrets, Vault) — base64 in Git is not a secret.
- **PDB** for anything you run more than one replica of, so node drains do not take the app down.
- **NetworkPolicy** default-deny plus explicit allow. In kind without a CNI that enforces policy this is inert — know whether your cluster actually implements it.

## Validation ladder

```powershell
kubectl apply -f k8s/ --dry-run=server      # schema + admission + immutability
kubeconform -strict -summary k8s/           # offline schema check in CI (if installed)
kubectl diff -f k8s/                        # what would change, before you change it
```

Server-side dry run is the highest-value step: it catches fields your cluster rejects for version reasons, and it is the only check that sees admission webhooks.

## Local kind differences worth knowing

- No cloud LoadBalancer. Expose via NodePort plus `extraPortMappings`, or install `cloud-provider-kind` / MetalLB.
- Storage: `standard` StorageClass is provided; `ReadWriteMany` usually is not.
- No external DNS, no real certs. Use `*.localhost` hosts and skip TLS locally.
- `imagePullPolicy: IfNotPresent` plus `kind load docker-image <img> --name <cluster>` is the fast inner loop — no registry required. `kind load` does not work with digest references; load by tag, keep digests for real environments.
