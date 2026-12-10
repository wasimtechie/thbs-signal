import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { LangfuseClient } from '@langfuse/client';
import { runAgent, withAgentRuntime } from './agent.js';

async function loadDatasetItems(langfuse, { name, description, items }) {
  let hostedItems = [];
  try {
    hostedItems = (await langfuse.dataset.get(name)).items;
  } catch (error) {
    if (error.statusCode !== 404) throw error;
    await langfuse.api.datasets.create({ name, description });
  }

  const existingIds = new Set(hostedItems.map((item) => item.id));
  for (const item of items.filter((item) => !existingIds.has(item.id))) {
    hostedItems.push(await langfuse.dataset.createItem({ ...item, datasetName: name }));
  }
  return hostedItems;
}

function normalizeAnswer(answer) {
  return answer.trimEnd().replace(/[.!?]+$/, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

async function scoreAnswer({ output, expectedOutput }) {
  const matches = typeof expectedOutput?.answer === 'string' &&
    normalizeAnswer(output.answer) === normalizeAnswer(expectedOutput.answer);
  return {
    name: 'answer_match',
    value: matches ? 1 : 0,
    comment: matches ? 'Expected answer matched.' : `Expected ${JSON.stringify(expectedOutput?.answer)}.`,
  };
}

async function scoreLookup({ output, expectedOutput }) {
  const matches = isDeepStrictEqual(output.lookupResult, expectedOutput?.lookupResult);
  return {
    name: 'lookup_match',
    value: matches ? 1 : 0,
    comment: matches ? 'Expected tool result matched.' : 'Tool result differed from the expected product or error.',
  };
}

try {
  await withAgentRuntime(async (openai, model) => {
    const path = new URL('./evaluation/product-lookup.json', import.meta.url);
    const sample = JSON.parse(await readFile(path, 'utf8'));
    const langfuse = new LangfuseClient();
    const items = await loadDatasetItems(langfuse, sample);
    const evaluators = [scoreAnswer, scoreLookup];

    const result = await langfuse.experiment.run({
      name: `Product lookup (${model})`,
      description: sample.description,
      data: items,
      maxConcurrency: 1,
      task: ({ input }) => runAgent(openai, model, input.question),
      evaluators,
    });

    console.log(await result.format({ includeItemResults: true }));
    if (result.itemResults.length !== items.length ||
        result.itemResults.some((item) => item.evaluations.length !== evaluators.length)) {
      throw new Error('Some dataset items did not produce both scores. Check the run output and traces.');
    }
  });
} catch (error) {
  console.error(`Evaluation failed: ${error.message}`);
  process.exitCode = 1;
}
