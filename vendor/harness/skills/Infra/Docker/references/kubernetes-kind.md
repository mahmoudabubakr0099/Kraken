# Kubernetes and kind on a laptop

## What kind actually is

`kind` (Kubernetes IN Docker) runs every cluster node as a Docker container using the `kindest/node` image. Inside each node container: containerd, kubelet, and for the control plane, etcd plus the API server. From Windows you see them as ordinary containers; from `kubectl` you see ordinary nodes.

That single fact explains the two most common confusions:

- **Docker Desktop → Kubernetes shows "0 clusters".** That page only manages Docker Desktop's own built-in cluster (kubeadm inside the Desktop VM). kind clusters are not registered there. Your nodes still appear under Containers as `kindest/node`.
- **Nodes cost memory while doing nothing.** A per-node containerd, kubelet, kube-proxy, and CNI agent is ~500 MB before a single workload runs.

Measured on this machine (`docker stats`):

| Node | RAM |
|---|---|
| control plane | ~0.88 GB |
| worker | ~0.53 GB |
| worker | ~0.60 GB |
| **3-node cluster total** | **~2.0 GB** |

A single-node cluster lands around 1.1–1.3 GB.

## One cluster with namespaces, or several clusters?

Default to one. Second clusters are expensive and rarely buy what people expect.

| Need | One cluster + namespaces | Second cluster |
|---|---|---|
| Isolate two apps | yes | yes, at 1.1+ GB extra |
| Different k8s version | no | yes — the real reason |
| Different CNI / ingress | no | yes |
| Hard blast radius (one cluster breaks, the other survives) | no | yes |
| Separate ingress ports | yes (`extraPortMappings` per cluster needs distinct host ports) | yes |
| Cost on 16 GB host | 0 | ~1.1–2.0 GB + a context to get wrong |

The exception worth knowing: `kind` gives each *cluster* its own kubeconfig context, and `kubectl` targets whichever is current. Two clusters means every command carries a context risk — `kubectl delete -A` against the wrong one. Namespaces in one cluster avoid that class of mistake entirely.

If a second cluster is genuinely wanted, budget for it: stop idle Compose stacks first, or the host will thrash.

## Lifecycle

On this machine `kind` is not on PATH:

```powershell
$kind = "{{HOME}}\Repos\researches\opal@hrms\.tools\kind.exe"
& $kind get clusters
& $kind create cluster --name opal --config k8s\kind-cluster.yaml
& $kind delete cluster --name opal     # this is the only correct way to remove nodes
```

Never `docker rm` a kind node container. kind tracks nodes in its own state plus a kubeconfig entry; removing the container directly leaves both stale and the next create fails with confusing errors. `kind delete cluster` cleans containers, volumes, and kubeconfig together.

## Config essentials

```yaml
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
name: opal
nodes:
  - role: control-plane
    extraPortMappings:
      - containerPort: 30080   # NodePort on the node
        hostPort: 8001
        listenAddress: "127.0.0.1"
      - containerPort: 6443    # API server
        hostPort: 9561
        listenAddress: "127.0.0.1"
  - role: worker
  - role: worker
```

- Bind `listenAddress: 127.0.0.1` for cluster-internal ports. Publishing 6443 on `0.0.0.0` exposes the API server to the LAN.
- Host ports must be free. Two clusters both mapping 6443 fail on the second create with "port already allocated".
- Three nodes is a testing luxury. For most laptop work one control plane plus one worker is enough, and it saves ~0.6 GB.

## Contexts and kubeconfig

```powershell
kubectl config get-contexts
kubectl config use-context kind-opal
kubectl --context kind-opal get nodes          # prefer the per-command flag in scripts
```

kind writes `kind-<name>` contexts into `%USERPROFILE%\.kube\config`. Docker Desktop, if its built-in Kubernetes is ever enabled, adds `docker-desktop` — two clusters, two contexts, and a `kubectl` that does whatever the current context says. In scripts and CI always pass `--context` explicitly instead of relying on the current one.

Combine kubeconfigs rather than overwriting: `KUBECONFIG=C:\path\a;C:\path\b` on Windows (semicolon, not colon).

## Daily loop

```powershell
kubectl get pods -A -o wide
kubectl get events -A --sort-by=.lastTimestamp | Select-Object -First 20
kubectl describe pod <pod> -n <ns>
kubectl logs <pod> -n <ns> --previous
kubectl apply -f k8s/ --dry-run=server
```

`--dry-run=server` catches admission, schema, and immutability errors that client-side validation misses, and it is the cheapest way to avoid a half-applied directory.

## Mapping a project to a cluster

Treat a cluster like a Compose project: one repo owns one cluster name, and the cluster should be recreatable from files in that repo (`kind-cluster.yaml` + manifests or Helm values). If you cannot rebuild it from the repo, it is a pet, not an environment. `kind export logs` and `kind get kubeconfig` exist but the repo should not depend on either.
