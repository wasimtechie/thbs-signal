import { pathToFileURL } from 'node:url';
import { observeOpenAI } from '@langfuse/openai';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { startActiveObservation } from '@langfuse/tracing';
import { NodeSDK } from '@opentelemetry/sdk-node';
import OpenAI from 'openai';

const catalog = new Map([
  ['MUG-101', { name: 'Ceramic mug', priceUsd: 14, inStock: true }],
  ['NOTE-202', { name: 'Lined notebook', priceUsd: 9, inStock: false }],
]);

const lookupTool = {
  type: 'function',
  function: {
    name: 'lookup_product',
    description: 'Look up a product by SKU in the demo catalog.',
    strict: true,
    parameters: {
      type: 'object',
      properties: { sku: { type: 'string' } },
      required: ['sku'],
      additionalProperties: false,
    },
  },
};

function lookupProduct(call) {
  return startActiveObservation('lookup_product', (tool) => {
    tool.update({ input: call.function.arguments });

    let sku;
    try {
      sku = JSON.parse(call.function.arguments)?.sku;
    } catch {
      // Invalid arguments are returned to the model as a tool error.
    }

    if (typeof sku !== 'string' || !sku.trim()) {
      const error = 'The lookup requires a non-empty SKU.';
      tool.update({ level: 'ERROR', statusMessage: error, output: { error } });
      return { error };
    }

    const product = catalog.get(sku.trim().toUpperCase());
    if (!product) {
      const error = 'SKU not found in the demo catalog.';
      tool.update({ level: 'ERROR', statusMessage: error, output: { error } });
      return { error };
    }

    tool.update({ output: product });
    return product;
  }, { asType: 'tool' });
}

export function runAgent(openai, model, question) {
  return startActiveObservation('product-lookup-agent', async (agent) => {
    agent.update({ input: { question } });
    console.error(`Langfuse trace ID: ${agent.traceId}`);

    const messages = [
      {
        role: 'system',
        content: 'You are a product catalog assistant. Use the lookup result to answer briefly. If the lookup returns an error, report it honestly. Never invent catalog data.',
      },
      { role: 'user', content: question },
    ];

    const lookup = await openai.chat.completions.create({
      model,
      messages,
      tools: [lookupTool],
      tool_choice: { type: 'function', function: { name: lookupTool.function.name } },
      parallel_tool_calls: false,
    });

    const assistant = lookup.choices[0]?.message;
    const calls = assistant?.tool_calls ?? [];
    const call = calls[0];
    if (calls.length !== 1 || call.type !== 'function' || call.function.name !== lookupTool.function.name) {
      throw new Error('The model did not return the expected product lookup call.');
    }

    const result = lookupProduct(call);
    const completion = await openai.chat.completions.create({
      model,
      messages: [
        ...messages,
        { role: 'assistant', content: assistant.content, tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) },
      ],
    });

    const answer = completion.choices[0]?.message.content;
    if (!answer) {
      throw new Error('The model returned no final answer.');
    }

    agent.update({ output: { answer, toolStatus: result.error ? 'error' : 'ok' } });
    return { answer, lookupResult: result };
  }, { asType: 'agent' });
}

export async function withAgentRuntime(run) {
  const requiredKeys = ['LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'OPENAI_API_KEY'];
  const missingKeys = requiredKeys.filter((key) => !process.env[key]?.trim());
  if (missingKeys.length > 0) {
    throw new Error(`Set ${missingKeys.join(', ')} in .env or in the environment.`);
  }

  const telemetry = new NodeSDK({ spanProcessors: [new LangfuseSpanProcessor()] });
  telemetry.start();
  try {
    const openai = observeOpenAI(new OpenAI({ maxRetries: 0, timeout: 20_000 }));
    const model = process.env.OPENAI_MODEL || 'gpt-4.1-mini';
    return await run(openai, model);
  } finally {
    await telemetry.shutdown();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const question = process.argv.slice(2).join(' ').trim() || 'How much does MUG-101 cost? Is it in stock?';
  try {
    const { answer } = await withAgentRuntime((openai, model) => runAgent(openai, model, question));
    console.log(answer);
  } catch (error) {
    console.error(`Agent failed: ${error.message}`);
    process.exitCode = 1;
  }
}
