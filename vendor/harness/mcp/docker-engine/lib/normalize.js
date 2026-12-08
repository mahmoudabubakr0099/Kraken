export const labelsOf = (object) => (object && object.Labels) || {};

export const composeProject = (container) => labelsOf(container)['com.docker.compose.project'] || null;

export const kindCluster = (container) => labelsOf(container)['io.x-k8s.kind.cluster'] || null;

export function containerName(container) {
  const name = (container.Names && container.Names[0]) || container.Id || 'unknown';
  return name.replace(/^\//, '');
}

/** Add :latest when a reference has no tag, so it can be matched against RepoTags. */
export function normalizeImage(reference = '') {
  const base = reference.split('@')[0];
  const slash = base.lastIndexOf('/');
  const colon = base.lastIndexOf(':');
  return colon > slash ? base : `${base}:latest`;
}
