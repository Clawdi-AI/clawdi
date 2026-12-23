# Clawdi product tour

Screens use a fictional Acme Market Intelligence workspace. All names, data, decisions, and activity are synthetic.

For setup instructions, use the [Clawdi Docs](https://docs.clawdi.ai): [deploy a Cloud Agent](https://docs.clawdi.ai/cloud-agents/deploy) or [connect an Agent](https://docs.clawdi.ai/getting-started/quickstart).

## One product, two run paths

A **Cloud Agent** runs in Clawdi. A **Connected Agent** runs on your computer. Agent software, such as Hermes, OpenClaw, Claude Code, or Codex, is a separate choice.

## Deploy a Cloud Agent

Choose Hermes or OpenClaw, select AI access and a model when required, then choose Basic or Performance compute. Review the monthly price before deploying.

![Deploy an Agent with Hermes, Clawdi AI, a main model, and Basic compute selected](images/cloud-deploy-agent.png)

## Choose from AI Providers

Clawdi AI uses Wallet funds. BYOK connects a supported provider, with model traffic billed by that provider. Custom OpenAI-compatible endpoints are also supported.

![AI Provider chooser with common providers and a custom OpenAI-compatible endpoint](images/cloud-ai-providers.png)

## Review activity

Overview shows Session starts, recent Sessions, and Library resources.

![Clawdi Overview with two running demo Agents and a populated 12-month Session activity heatmap](images/dashboard-activity.png)

## Open a running Agent

Cloud Agent Overview starts with Chat on the web, Chat via channels, and AI Providers. Web chat opens OpenClaw Control UI or Hermes Dashboard; Hermes defaults to Chat. Until the Agent has its first session, the web chat card also offers a first task to copy into the chat. The sidebar orders Overview, the runtime dashboard, Channels, AI Providers, then Sessions.

The Recent sessions section sits beside Compute, or Status for Connected Agents, and stacks above it on mobile. Compute separates runtime health from the current plan, hardware, and billing. Included Basic reads "Included with your plan"; other subscriptions show confirmed billing dates. Eligible upgrade and payment-recovery shortcuts open existing Settings or Wallet controls. Workspace and Shared follow as separate sections, each with two-column resource lists on desktop.

![A running Hermes Cloud Agent with one linked Project, recent Sessions, and 25 Memories](images/dashboard-preview.png)

See [states and recovery](https://docs.clawdi.ai/cloud-agents/states-and-recovery) for unclear runtime status.

## Link Projects

A Project groups Skills and Vault access. Link a Project to share those resources with an Agent.

![Four synthetic Projects covering market intelligence, competitive research, customer advisory work, and launch intelligence](images/cloud-projects.png)

See [Projects and sharing](https://docs.clawdi.ai/guides/projects-and-sharing).

## Reuse Skills

Project Skills are Cloud-owned instructions. Agent Skills remain in the Agent software and appear as read-only inventory.

![Four synthetic Projects containing 14 Project Skills and four attached Vaults](images/cloud-skills.png)

See [Skills](https://docs.clawdi.ai/guides/skills).

## Scope secrets with Vaults

Vault access follows Project boundaries. The demo Vaults are empty.

![Four empty synthetic Vaults attached to four demo Projects](images/cloud-vaults.png)

Add secrets through the Vault interface and attach each Vault only where needed.

## Use Connector tools

Some Connectors work without account authorization. Authorized external accounts appear in the Overview Connector count.

![Code Interpreter ready with five tools and no account connection required](images/cloud-connector-codeinterpreter.png)

See [Connect an app](https://docs.clawdi.ai/guides/workflows/connect-an-app).

## Connect messaging Channels

Channels link Telegram, Discord, or compatible WhatsApp bots to Cloud Agents.

![Four Clawdi messaging Channels ready to link to an Agent](images/cloud-channels.png)

See [Channels](https://docs.clawdi.ai/guides/channels).

## Keep durable context

Memories store concise account-level facts and preferences. Credentials belong in Vaults.

![Twenty-five synthetic Memories covering research cadence, decisions, formatting preferences, and demo safeguards](images/cloud-memories.png)

See [Memories](https://docs.clawdi.ai/guides/memories).

## Review Agent history

Sessions provide searchable conversation history. Availability depends on Agent software and connection path.

![Populated synthetic Session history grouped by recent activity](images/cloud-sessions.png)

See [Sessions](https://docs.clawdi.ai/guides/sessions).

## Use the remote Workspace

Files opens a Cloud Agent's private Workspace. Keep important work in source control or another durable system; deleting the Agent removes its remote resources.

![Twelve synthetic long-term Workspace files in the Acme demo folder](images/cloud-files.png)

See [OpenClaw Control UI, Hermes Dashboard, Files, and Terminal](https://docs.clawdi.ai/cloud-agents/agent-interface-and-terminal).

## Next

- [Give an Agent shared context](https://docs.clawdi.ai/guides/workflows/give-an-agent-context)
- [Connect an app](https://docs.clawdi.ai/guides/workflows/connect-an-app)
- [Share a Project](https://docs.clawdi.ai/guides/workflows/share-a-project)
- [Configure Cloud Agent AI access](https://docs.clawdi.ai/cloud-agents/ai-access)
