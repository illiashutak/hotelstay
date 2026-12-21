/** Checks real responses against the OpenAPI file, which is the source of truth. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { parse } from 'yaml';

interface Response {
  $ref?: string;
  content?: Record<string, unknown>;
}

interface Operation {
  operationId: string;
  responses: Record<string, Response>;
}

export interface Contract {
  /** Throws unless the status is described for the operation and the body fits its schema. */
  check(operationId: string, response: { status: number; type: string; text: string }): void;
  /** Operations that no call to check() has covered. */
  uncovered(): string[];
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const escape = (part: string) => part.replaceAll('~', '~0').replaceAll('/', '~1');

export function loadContract(file: string): Contract {
  const document = parse(readFileSync(join(__dirname, '../../../contracts', file), 'utf8')) as {
    paths: Record<string, Record<string, unknown>>;
    components: { responses: Record<string, Response> };
  };
  const ajv = new Ajv2020({ strict: false, validateSchema: false, allErrors: true });
  addFormats(ajv);
  ajv.addSchema(document, 'contract');

  const operations = new Map<string, { pointer: string; operation: Operation }>();
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of METHODS.filter((name) => name in item)) {
      const operation = item[method] as Operation;
      operations.set(operation.operationId, {
        pointer: `/paths/${escape(path)}/${method}`,
        operation,
      });
    }
  }
  const covered = new Set<string>();

  return {
    check(operationId, { status, type, text }) {
      const found = operations.get(operationId);
      if (!found) {
        throw new Error(`no operation ${operationId} in ${file}`);
      }
      let response = found.operation.responses[String(status)];
      let pointer = `${found.pointer}/responses/${status}`;
      if (response?.$ref) {
        pointer = response.$ref.slice(1);
        response = document.components.responses[pointer.split('/').at(-1) ?? ''];
      }
      // a described answer without a body, such as 204
      if (response && !response.content && text === '') {
        covered.add(operationId);
        return;
      }
      if (!response?.content?.[type]) {
        throw new Error(`${operationId}: ${status} ${type} is not described in ${file}`);
      }
      const validate = ajv.getSchema(`contract#${pointer}/content/${escape(type)}/schema`);
      if (!validate) {
        throw new Error(`${operationId}: ${status} has no schema`);
      }
      if (!validate(JSON.parse(text))) {
        throw new Error(`${operationId} ${status}: ${ajv.errorsText(validate.errors)}`);
      }
      covered.add(operationId);
    },
    uncovered: () => [...operations.keys()].filter((id) => !covered.has(id)),
  };
}
