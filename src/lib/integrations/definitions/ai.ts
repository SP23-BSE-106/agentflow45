/**
 * Tier-2 declarative connectors — AI (AF-021).
 *
 * Every endpoint here is a real public API operation, verified against
 * the provider's documented REST API. No live call is made in-sandbox;
 * the parameterized catalog test proves request construction (method +
 * URL + auth) for each operation through the stub transport.
 */

import { z } from 'zod'

import type { ConnectorDefinition } from '../definition'

export const AI_DEFINITIONS: ConnectorDefinition[] = [
  {
    id: 'openai',
    displayName: 'OpenAI',
    category: 'AI',
    logoSlug: 'openai',
    credentialType: 'apiKey',
    auth: { kind: 'token', field: 'apiKey', placement: 'header' },
    baseUrl: 'https://api.openai.com',
    operations: [
      {
        name: 'listModels',
        displayName: 'List Models',
        description: 'List available models.',
        method: 'GET',
        path: '/v1/models',
        inputSchema: z.object({}),
      },
      {
        name: 'createChatCompletion',
        displayName: 'Create Chat Completion',
        description: 'Create a chat completion.',
        method: 'POST',
        path: '/v1/chat/completions',
        inputSchema: z.object({
          model: z.string().min(1),
          messages: z.array(z.looseObject({})).min(1),
          temperature: z.number().optional(),
        }),
        body: ['model', 'messages', 'temperature'],
      },
    ],
  },
  {
    id: 'anthropic',
    displayName: 'Anthropic',
    category: 'AI',
    logoSlug: 'anthropic',
    credentialType: 'apiKey',
    auth: {
      kind: 'token',
      field: 'apiKey',
      placement: 'header',
      header: 'x-api-key',
      prefix: '',
      extraHeaders: { 'anthropic-version': '2023-06-01' },
    },
    baseUrl: 'https://api.anthropic.com',
    operations: [
      {
        name: 'createMessage',
        displayName: 'Create Message',
        description: 'Create a message.',
        method: 'POST',
        path: '/v1/messages',
        inputSchema: z.object({
          model: z.string().min(1),
          max_tokens: z.number().int().positive(),
          messages: z.array(z.looseObject({})).min(1),
        }),
        body: ['model', 'max_tokens', 'messages'],
      },
      {
        name: 'listModels',
        displayName: 'List Models',
        description: 'List available models.',
        method: 'GET',
        path: '/v1/models',
        inputSchema: z.object({}),
      },
    ],
  },
  {
    id: 'gemini',
    displayName: 'Google Gemini',
    category: 'AI',
    logoSlug: 'googlegemini',
    credentialType: 'apiKey',
    auth: { kind: 'token', field: 'apiKey', placement: 'query', param: 'key' },
    baseUrl: 'https://generativelanguage.googleapis.com',
    operations: [
      {
        name: 'listModels',
        displayName: 'List Models',
        description: 'List available models.',
        method: 'GET',
        path: '/v1beta/models',
        inputSchema: z.object({}),
      },
      {
        name: 'generateContent',
        displayName: 'Generate Content',
        description: 'Generate content. The contents array is the provider shape.',
        method: 'POST',
        path: '/v1beta/models/{model}:generateContent',
        inputSchema: z.object({
          model: z.string().min(1),
          contents: z.array(z.looseObject({})).min(1),
        }),
        body: ['contents'],
      },
    ],
  },
  {
    id: 'huggingface',
    displayName: 'Hugging Face',
    category: 'AI',
    logoSlug: 'huggingface',
    credentialType: 'apiToken',
    auth: { kind: 'token', field: 'token', placement: 'header' },
    // HF retired api-inference.huggingface.co (Nov 2025): the Inference
    // API now lives behind the Inference Providers router, same
    // /models/{id} shape under /hf-inference.
    baseUrl: 'https://router.huggingface.co/hf-inference',
    operations: [
      {
        name: 'runInference',
        displayName: 'Run Inference',
        description: 'Run inference on a model. The inputs field is the provider shape.',
        method: 'POST',
        path: '/models/{modelId}',
        inputSchema: z.object({
          modelId: z.string().min(1),
          inputs: z.union([z.string(), z.looseObject({})]),
        }),
        body: ['inputs'],
      },
    ],
  },
  {
    id: 'mistral',
    displayName: 'Mistral AI',
    category: 'AI',
    logoSlug: 'mistralai',
    credentialType: 'apiKey',
    auth: { kind: 'token', field: 'apiKey', placement: 'header' },
    baseUrl: 'https://api.mistral.ai',
    operations: [
      {
        name: 'listModels',
        displayName: 'List Models',
        description: 'List available models.',
        method: 'GET',
        path: '/v1/models',
        inputSchema: z.object({}),
      },
      {
        name: 'createChatCompletion',
        displayName: 'Create Chat Completion',
        description: 'Create a chat completion.',
        method: 'POST',
        path: '/v1/chat/completions',
        inputSchema: z.object({
          model: z.string().min(1),
          messages: z.array(z.looseObject({})).min(1),
        }),
        body: ['model', 'messages'],
      },
    ],
  },
  {
    id: 'replicate',
    displayName: 'Replicate',
    category: 'AI',
    logoSlug: 'replicate',
    credentialType: 'apiToken',
    auth: { kind: 'token', field: 'token', placement: 'header' },
    baseUrl: 'https://api.replicate.com',
    operations: [
      {
        name: 'createPrediction',
        displayName: 'Create Prediction',
        description: 'Create a prediction. The input object is the model shape.',
        method: 'POST',
        path: '/v1/predictions',
        inputSchema: z.object({
          model: z.string().optional(),
          version: z.string().optional(),
          input: z.looseObject({}),
        }),
        body: ['model', 'version', 'input'],
      },
      {
        name: 'getPrediction',
        displayName: 'Get Prediction',
        description: 'Read one prediction by id.',
        method: 'GET',
        path: '/v1/predictions/{id}',
        inputSchema: z.object({ id: z.string().min(1) }),
      },
    ],
  },
  {
    id: 'elevenlabs',
    displayName: 'ElevenLabs',
    category: 'AI',
    logoSlug: 'elevenlabs',
    credentialType: 'apiKey',
    auth: { kind: 'token', field: 'apiKey', placement: 'header', header: 'xi-api-key', prefix: '' },
    baseUrl: 'https://api.elevenlabs.io',
    operations: [
      {
        name: 'listVoices',
        displayName: 'List Voices',
        description: 'List available voices.',
        method: 'GET',
        path: '/v1/voices',
        inputSchema: z.object({}),
      },
      {
        name: 'getVoice',
        displayName: 'Get Voice',
        description: 'Read one voice by id.',
        method: 'GET',
        path: '/v1/voices/{voiceId}',
        inputSchema: z.object({ voiceId: z.string().min(1) }),
      },
    ],
  },

  {
    id: 'perplexity',
    displayName: 'Perplexity',
    category: 'AI',
    logoSlug: 'perplexity',
    credentialType: 'apiKey',
    auth: { kind: 'token', field: 'apiKey', placement: 'header' },
    baseUrl: 'https://api.perplexity.ai',
    operations: [
      {
        name: 'createChatCompletion',
        displayName: 'Create Chat Completion',
        description: 'Create a chat completion.',
        method: 'POST',
        path: '/chat/completions',
        inputSchema: z.object({
          model: z.string().min(1),
          messages: z.array(z.looseObject({})).min(1),
        }),
        body: ['model', 'messages'],
      },
    ],
  },

  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    category: 'AI',
    logoSlug: 'deepseek',
    credentialType: 'apiKey',
    auth: { kind: 'token', field: 'apiKey', placement: 'header' },
    baseUrl: 'https://api.deepseek.com',
    operations: [
      {
        name: 'listModels',
        displayName: 'List Models',
        description: 'List available models.',
        method: 'GET',
        path: '/v1/models',
        inputSchema: z.object({}),
      },
      {
        name: 'createChatCompletion',
        displayName: 'Create Chat Completion',
        description: 'Create a chat completion.',
        method: 'POST',
        path: '/v1/chat/completions',
        inputSchema: z.object({
          model: z.string().min(1),
          messages: z.array(z.looseObject({})).min(1),
        }),
        body: ['model', 'messages'],
      },
    ],
  },
]
