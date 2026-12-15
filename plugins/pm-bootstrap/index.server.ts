import type { PluginServerContext } from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  server.addHook("agent.open.before", async ({ request }) => {
    if (!["pm", "mpm"].includes(request.labels.role ?? "") || !request.capabilities.appendSystemPrompt) return;

    // Labels are data, not arbitrary system instructions.
    const project = request.labels.project ?? "";
    const name = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(project) ? project + " " : "";
    return {
      ...request,
      appendSystemPrompt: [
        ...(request.appendSystemPrompt ?? []),
        `You are the ${name}PM: load the orchestrate skill and its references/local.md before acting.`,
      ],
    };
  });
  return () => {};
}
