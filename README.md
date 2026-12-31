# AgentFlow

AgentFlow is a web application for building, testing, and running AI agents as visual workflows. Describe an agent in plain language or assemble its steps on a drag-and-drop canvas, connect an AI model and app integrations, add your own documents, then test or publish the result.

## What it does

- **Build agents and workflows:** Create agents from a prompt or use the visual React Flow builder. Add triggers, AI/model steps, HTTP requests, code and data steps, conditions, branching, merging, waits, and other workflow controls.
- **Start workflows in different ways:** Use manual runs, webhooks, schedules, and forms. Scheduled triggers are checked by the configured daily Vercel cron, or can be called by an external scheduler.
- **Run and connect agents:** Test agents in the app, inspect run history and analytics, and call published agents through the execution API. Workflows can also call other agents.
- **Use AI providers:** Configure a provider key in the app or provide a server-side provider key. Presets include OpenRouter, NVIDIA, Hugging Face, Moonshot, Google Gemini, OpenAI, Groq, xAI Grok, Anthropic, and Cohere, plus custom OpenAI-compatible endpoints.
- **Connect apps:** Add credentials and use available integration nodes/connectors, including Gmail, Google Drive, Google Sheets, Slack, GitHub, Notion, Airtable, Asana, Discord, HubSpot, Trello, and other catalogued services. Availability and required credentials vary by connector.
- **Ground answers in your files:** Upload documents to a knowledge base, retrieve relevant passages for agent runs, and return source information with grounded answers.
- **Manage an account and workspace:** Sign up and sign in, manage agents, credentials, API keys, integrations, profile/settings, billing, and run analytics from the dashboard.
- **Use the public execution API:** Execute an agent with a bearer API key from an application or service.

Plan limits and prices are enforced by the application: Free includes a 90-day trial, up to 100 runs per month, 10 agents, and 25 knowledge-base documents. Pro is a one-time $19 payment for 30 days of access, with limits of 5,000 runs per month, 100 agents, and 500 documents. Limits and pricing are defined in [`src/lib/billing/plans.ts`](src/lib/billing/plans.ts) and may change with the project.

## Technology

- Next.js 16 App Router and React 19
- TypeScript
- Tailwind CSS 4
- React Flow for the workflow canvas
- MongoDB for application data
- AI-provider APIs and Hugging Face Transformers for model and embedding operations
- Stripe for paid access
- Vercel deployment configuration, including a scheduled trigger check

## Requirements

- Node.js 20.9 or later
- npm
- A MongoDB instance, local or hosted

## Run locally

1. Install dependencies:

   ```sh
   npm ci
   ```

2. Create `.env.local` in the repository root. Start with the required settings below, replacing the placeholders with your own values:

   ```dotenv
   MONGODB_URI=mongodb://127.0.0.1:27017/agentflow
   MONGODB_DB=agentflow
   JWT_SECRET=replace-with-a-random-secret-at-least-32-characters-long
   ENCRYPTION_KEY=replace-with-a-different-random-secret-at-least-32-characters-long
   ```

   Generate strong secrets rather than using the example text. For example, run this twice to get two independent values:

   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

   `MONGODB_DB` is optional and defaults to `agentflow`. MongoDB, `JWT_SECRET`, and `ENCRYPTION_KEY` are needed for normal application operation. Keep `.env.local` private; it is ignored by Git.

3. Start the development server:

   ```sh
   npm run dev
   ```

4. Open [http://localhost:3000](http://localhost:3000), create an account, and build an agent. Configure an AI provider and any integrations the workflow needs in the app.

### Optional service configuration

These settings are only needed for the corresponding features:

| Feature | Environment variables |
| --- | --- |
| Email verification, password reset, and other transactional email | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`; optionally `SMTP_FROM` and `SMTP_NO_REPLY` |
| Google sign-in | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and, when needed, `GOOGLE_REDIRECT_URI` |
| Stripe payments | `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`; set `DOMAIN` to the public application origin |
| Scheduled triggers in production | `CRON_SECRET` for authenticating the trigger-check endpoint |
| Shared AI-provider credentials | Provider-specific keys, such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, or `GOOGLE_API_KEY`; alternatively, users can add keys in the app |

Use Stripe test-mode keys outside production and live-mode keys in production. Do not put credentials in source files or commit them.

## Using the execution API

Create an agent in AgentFlow, obtain an API key from its deployment/API-key controls, then send a request to `/api/execute`:

```sh
curl -X POST http://localhost:3000/api/execute \
  -H "Authorization: Bearer YOUR_AGENT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "agentId": "YOUR_AGENT_ID",
    "input": "Summarize the latest support request."
  }'
```

The request requires an `agentId` and non-empty `input`. The optional `topK` value controls how many knowledge-base results are retrieved. The API validates the key and workspace access before running the agent. The in-app **Docs** page contains the current request/response examples and error reference.

## Project layout

```text
src/
  app/                 Pages, dashboard screens, and API route handlers
  components/          Shared UI, layouts, builder, and feature components
  lib/
    agents/            Agent validation and status helpers
    ai/                Planning, model routing, generation, and editing
    auth/              Session and token helpers
    billing/           Plans, entitlements, and metering
    engine/            Queue and worker support
    execution/         Run state, checkpoints, and resume helpers
    integrations/      Connector catalog, credentials, and adapters
    knowledge/         Knowledge retrieval and answer handling
    mongo/             MongoDB collections and data access
    nodes/             Workflow node registry and executors
    orchestration/     Multi-agent orchestration
    rag/               Upload, chunking, embeddings, retrieval, and vector storage
    workflow/          Workflow graph validation, generation, and execution
scripts/               Migration and verification utilities
tests/                 Workflow, API, hardening, and end-to-end test suites
```

API endpoints are organized under `src/app/api`. The API catch-all and rewrites in `next.config.ts` preserve public route URLs while dispatching related handlers through fewer Next.js route entry points.

## Useful commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the local development server |
| `npm run build` | Create a production build |
| `npm run start` | Serve the production build |
| `npm run lint` | Run ESLint |
| `npm test` | Run the workflow, production-hardening, and phase 0–3 suites |
| `npm run test:automation` | Run the automation suite |
| `npm run test:e2e` | Run orchestration end-to-end tests |

The test suites use their own TypeScript configurations and runners under `tests/`. Some suites compile generated output into ignored `out/` directories.

## Deployment

The project includes Vercel configuration in [`vercel.json`](vercel.json), which installs dependencies with `npm ci` and schedules `/api/triggers/check` daily at 05:00 UTC. Set the required MongoDB and secret variables in the deployment environment, then configure the optional provider, email, OAuth, payment, domain, and cron variables for the features you enable. Production must use strong secrets and live Stripe keys. Never deploy a local `.env.local` file.

For the API endpoint details, request examples, and user-facing getting-started guide, open the app's `/docs` page.
