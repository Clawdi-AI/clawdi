import { AGENT_FILES } from "@/lib/agent-files";

export function llmsTxt(publicOrigin: string, instanceOrigin: string): string {
	return `# Clawdi
> Clawdi hosts OpenClaw and Hermes agents in the cloud and connects agents running on your own computer. Hosting on Clawdi Cloud starts at $10 per agent per month. Model usage is billed separately, or you can bring your own API key.

## Agents
- [Get started](${publicOrigin}${AGENT_FILES.getStarted.path}): Follow this guide to connect your machine and sync your agents.
- [Clawdi skill](${publicOrigin}${AGENT_FILES.skill.path}): The bundled Agent Skill, installed by clawdi setup for supported agents.
- [Skill discovery index](${publicOrigin}${AGENT_FILES.discoveryIndex.path}): Agent Skills Discovery RFC v0.2.0 metadata and integrity digest.
- [CLI installer](https://clawdi.ai/install.sh): Install the Clawdi CLI on macOS or Linux.
- [CLI installer for Windows](https://clawdi.ai/install.ps1): Install the Clawdi CLI on Windows with PowerShell.

## Documentation
- [Documentation index](https://docs.clawdi.ai/llms.txt): Discover the full product documentation.
- [Connected Agent quickstart](https://docs.clawdi.ai/getting-started/quickstart): Set up and connect your own agents.

## Product
- [Dashboard](${instanceOrigin}/): Manage your agents, sessions, memory, skills, and vaults.
- [Pricing](https://clawdi.ai/pricing): Cloud plans and pricing.
- [Hermes hosting](https://clawdi.ai/hermes): Run a Hermes agent in the cloud.
- [OpenClaw hosting](https://clawdi.ai/openclaw): Run an OpenClaw agent in the cloud.

## Hosting guides
- [How to choose OpenClaw hosting](https://clawdi.ai/guides/openclaw-hosting): Managed plans and a VPS compared.
- [How to choose Hermes hosting](https://clawdi.ai/guides/hermes-hosting): Hermes Cloud, managed plans, and a VPS compared.

## Comparisons
- [All comparisons](https://clawdi.ai/compare): Clawdi and other ways to run agents.
- [Clawdi vs Hostinger](https://clawdi.ai/compare/hostinger): Managed OpenClaw and Hermes, prepaid or monthly.
- [Clawdi vs Cloudways](https://clawdi.ai/compare/cloudways): Managed OpenClaw and Hermes, with backups or pay-as-you-go AI.
- [Clawdi vs Hermes Cloud](https://clawdi.ai/compare/hermes-cloud): Hermes hosting from Nous Research.
- [Clawdi vs VPS self-hosting](https://clawdi.ai/compare/self-hosting): Running the server yourself.
- [Clawdi vs OpenAI dots](https://clawdi.ai/compare/openai-dots): The always-on agent in ChatGPT.
- [Clawdi vs Tasks in Gemini](https://clawdi.ai/compare/gemini-spark): Google's task feature in the Gemini app, formerly Gemini Spark.
- [Clawdi vs Meta Muse](https://clawdi.ai/compare/meta-muse): Meta's personal agent.
- [Clawdi vs Grok Bot](https://clawdi.ai/compare/grok-bot): SpaceXSI's team of bots.
- [Clawdi vs Perplexity Computer](https://clawdi.ai/compare/perplexity-computer): Perplexity's multi-model agent.
- [Clawdi vs Cue by Manus](https://clawdi.ai/compare/cue): Agents with their own phone, email, and wallet.

## Open source
- [GitHub](https://github.com/Clawdi-AI/clawdi): Source code, issues, and contributions.
- [AGENTS.md](https://github.com/Clawdi-AI/clawdi/blob/main/AGENTS.md): Contributor setup and verification commands.
`;
}
