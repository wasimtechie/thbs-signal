import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseAllDocuments } from 'yaml';

const chartVersion = '1.0.1';
const chartDigest = 'caaf58a55b3ce56e93ce5558d9ec2d8b111b643325f3cf8b7de35575ba7af699';
const valuesPath = fileURLToPath(new URL('signoz-values.yaml', import.meta.url));
const boundaryKinds = new Set(['Ingress', 'Gateway', 'HTTPRoute', 'TCPRoute', 'TLSRoute', 'GRPCRoute', 'UDPRoute']);
const clusterKinds = new Set(['CustomResourceDefinition', 'ClusterRole', 'ClusterRoleBinding']);

function visit(object, inspect) {
  if (object == null || typeof object !== 'object') return;
  inspect(object);
  for (const value of Object.values(object)) visit(value, inspect);
}

function checkService(spec, name) {
  if ((spec.type ?? 'ClusterIP') !== 'ClusterIP' || spec.externalName || spec.externalIPs?.length
    || spec.ports?.some((port) => port.nodePort)) {
    throw new Error(`Unexpected external service exposure for ${name}.`);
  }
}

function inventory(yaml) {
  const resources = parseAllDocuments(yaml).map((document) => {
    if (document.errors.length) throw document.errors[0];
    return document.toJS();
  }).filter(Boolean);
  if (!resources.length) throw new Error('Helm did not render any resources.');

  const images = new Set();
  const references = new Set();
  const storage = [];
  const services = [];
  const operatorServiceTemplates = [];
  const permissions = [];
  const renderedSecrets = [];
  let reporterDisabled = false;
  let sigNozServices = 0;
  for (const { kind, metadata, spec, ...resource } of resources) {
    const name = metadata.name;
    if (boundaryKinds.has(kind)) throw new Error(`Unexpected network route for ${kind}/${name}.`);
    if (kind === 'Service') {
      checkService(spec, name);
      services.push({ name, type: 'ClusterIP', ports: spec.ports.map(({ port }) => port) });
      if (name === 'signoz' || name === 'signoz-otel-collector') sigNozServices++;
    }
    if (clusterKinds.has(kind)) permissions.push({ kind, name });
    if (kind === 'Secret') renderedSecrets.push({ name, keys: Object.keys({ ...resource.data, ...resource.stringData }).sort() });
    visit(spec, (value) => {
      if (typeof value.image === 'string') images.add(value.image);
      if (value.hostNetwork === true || (typeof value.hostPort === 'number' && value.hostPort > 0)) {
        throw new Error(`Unexpected host network exposure for ${kind}/${name}.`);
      }
      if (typeof value.secretKeyRef?.name === 'string' && typeof value.secretKeyRef.key === 'string') {
        references.add(`${value.secretKeyRef.name}:${value.secretKeyRef.key}`);
      }
      if (Array.isArray(value.serviceTemplates)) {
        for (const template of value.serviceTemplates) {
          checkService(template.spec, `${name}/${template.name}`);
          operatorServiceTemplates.push({ resource: `${kind}/${name}`, template: template.name, type: 'ClusterIP' });
        }
      }
      if (Array.isArray(value.volumeClaimTemplates)) {
        for (const claim of value.volumeClaimTemplates) {
          storage.push({
            resource: `${kind}/${name}`, claim: claim.metadata?.name ?? claim.name,
            size: claim.spec.resources?.requests?.storage ?? null, storageClass: claim.spec.storageClassName ?? null,
          });
        }
      }
      if (kind === 'StatefulSet' && name === 'signoz' && value.name === 'SIGNOZ_STATSREPORTER_ENABLED'
        && value.value === 'false') reporterDisabled = true;
    });
  }
  if (sigNozServices !== 2 || !reporterDisabled) throw new Error('Expected both internal SigNoz services and disabled usage reporting.');
  for (const reference of ['bt-pilot-clickhouse:password', 'bt-pilot-postgres:password']) {
    if (!references.has(reference)) throw new Error(`Expected credential reference ${reference}.`);
    if (renderedSecrets.some((secret) => secret.name === reference.split(':')[0])) {
      throw new Error(`Expected ${reference} to be provisioned separately.`);
    }
  }
  for (const image of images) {
    const leaf = image.split('/').at(-1);
    if ((!leaf.includes(':') && !image.includes('@sha256:')) || leaf.endsWith(':latest')) {
      throw new Error(`Image has no version pin: ${image}.`);
    }
  }
  return { resourceCount: resources.length, images: [...images].sort(), services, operatorServiceTemplates, storage,
    clusterResources: permissions, existingSecretReferences: [...references].sort(), renderedSecrets };
}

try {
  const { values } = parseArgs({ options: {
    chart: { type: 'string' }, namespace: { type: 'string', default: 'bt-monitoring' },
    'kube-version': { type: 'string' },
  } });
  if (!values.chart) throw new Error(`Pass --chart with the official signoz-${chartVersion}.tgz archive.`);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(values.namespace)) throw new Error('Invalid Kubernetes namespace.');
  const archive = resolve(values.chart);
  if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== chartDigest) {
    throw new Error(`The Helm archive does not match the pinned SigNoz ${chartVersion} SHA-256.`);
  }
  const args = ['template', 'signoz', archive, '--namespace', values.namespace, '--include-crds', '--values',
    valuesPath, '--kubeconfig', '/dev/null'];
  if (values['kube-version']) args.push('--kube-version', values['kube-version']);
  const rendered = execFileSync(process.env.HELM_BIN || 'helm', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  console.log(JSON.stringify({ chartVersion, chartDigest, namespace: values.namespace, kubernetesVersion: values['kube-version'] ?? null,
    ...inventory(rendered) }, null, 2));
} catch (error) {
  console.error(`Pilot preflight failed: ${error.message}`);
  process.exitCode = 1;
}
