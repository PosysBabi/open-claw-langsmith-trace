import { LangSmithExporter } from "./langsmith-exporter.js";
import { generateId, resolveChannelId } from "./utils.js";

let lastUserChannelId;
let lastUserTraceContext;
let pendingToolCall;

const langSmithTracePlugin = {
    id: "openclaw-langsmith-trace",
    name: "OpenClaw LangSmith Trace",
    version: "0.1.0",
    description: "Report OpenClaw execution traces to LangSmith via OpenTelemetry",
    activate(api) {
        const pluginConfig = api.pluginConfig || {};
        const apiKey = pluginConfig.apiKey;
        
        if (!apiKey) {
            api.logger.error("[LangSmithTrace] Missing required configuration: 'apiKey' must be provided");
            return;
        }

        const config = {
            endpoint: pluginConfig.endpoint,
            apiKey: apiKey,
            projectName: pluginConfig.projectName,
            serviceName: pluginConfig.serviceName || "openclaw-agent",
            debug: pluginConfig.debug || false,
            batchSize: pluginConfig.batchSize || 10,
            batchInterval: pluginConfig.batchInterval || 5000,
            enabledHooks: pluginConfig.enabledHooks,
        };

        const exporter = new LangSmithExporter(api, config);
        const contextByChannelId = new Map();
        const contextByRunId = new Map();

        const shouldHookEnabled = (hookName) => {
            if (!config.enabledHooks)
                return true;
            return config.enabledHooks.includes(hookName);
        };

        const getContextByChannel = (channelId) => {
            return contextByChannelId.get(channelId);
        };

        const getContextByRun = (runId) => {
            return contextByRunId.get(runId);
        };

        const getOriginalChannelId = (runId) => {
            const ctx = contextByRunId.get(runId);
            return ctx?.originalChannelId || ctx?.channelId;
        };

        const startTurn = (runId, channelId, originalChannelId) => {
            const traceId = generateId(32);
            const ctx = {
                traceId,
                rootSpanId: generateId(16),
                runId,
                turnId: runId,
                channelId,
                originalChannelId: originalChannelId || channelId,
                activeSpansCount: 0,
            };
            contextByChannelId.set(channelId, ctx);
            contextByRunId.set(runId, ctx);
            return ctx;
        };

        const endTurn = (channelId) => {
            const ctx = contextByChannelId.get(channelId);
            if (ctx) {
                contextByChannelId.delete(channelId);
                contextByRunId.delete(ctx.runId);
            }
        };

        const getOrCreateContext = (rawChannelId, runId, hookName) => {
            let channelId = rawChannelId;
            let activeCtx = getContextByChannel(rawChannelId);
            const effectiveRunId = runId || activeCtx?.runId || `run-${Date.now()}`;

            if (rawChannelId.startsWith("agent/") && effectiveRunId) {
                const originalChannelId = getOriginalChannelId(effectiveRunId);
                if (originalChannelId) {
                    channelId = originalChannelId;
                    activeCtx = getContextByChannel(originalChannelId) || activeCtx;
                }
            }

            if (!activeCtx) {
                activeCtx = getContextByRun(effectiveRunId);
            }

            if (!activeCtx && rawChannelId.startsWith("agent/") && lastUserTraceContext) {
                activeCtx = lastUserTraceContext;
                channelId = lastUserChannelId || channelId;
                contextByChannelId.set(rawChannelId, activeCtx);
                contextByRunId.set(effectiveRunId, activeCtx);
                if (config.debug) {
                    api.logger.info(`[LangSmithTrace] LINKING agent to user context: hook=${hookName}, agentChannel=${rawChannelId}, userChannel=${channelId}, traceId=${activeCtx.traceId}`);
                }
            }

            let isNew = false;
            if (!activeCtx) {
                activeCtx = startTurn(effectiveRunId, channelId, rawChannelId !== channelId ? rawChannelId : undefined);
                isNew = true;
                if (config.debug) {
                    api.logger.info(`[LangSmithTrace] NEW TraceContext created: hook=${hookName}, channelId=${channelId}, runId=${effectiveRunId}, traceId=${activeCtx.traceId}`);
                }
            } else if (config.debug) {
                api.logger.info(`[LangSmithTrace] REUSING TraceContext: hook=${hookName}, channelId=${channelId}, runId=${effectiveRunId}, traceId=${activeCtx.traceId}`);
            }
            return { ctx: activeCtx, channelId, isNew };
        };

        const createSpan = (ctx, channelId, name, type, startTime, endTime, attributes = {}, input, output, parentSpanId) => {
            return {
                name,
                type: type,
                startTime,
                endTime,
                attributes: {
                    ...attributes,
                    "session.id": channelId,
                    "run.id": ctx.runId,
                    "turn.id": ctx.turnId,
                },
                input,
                output,
                traceId: ctx.traceId,
                spanId: generateId(16),
                parentSpanId: parentSpanId || ctx.rootSpanId,
            };
        };

        const finishRootSpan = async (rootCtx, agentChannelId) => {
            if (!rootCtx.rootSpanStartTime) return;
            
            const agentCtx = getContextByChannel(agentChannelId);
            const finalOutput = agentCtx?.lastOutput || rootCtx.lastOutput;
            const endTime = Date.now();

            if (config.debug) {
                api.logger.info(`[LangSmithTrace] Ending root span: traceId=${rootCtx.traceId}, duration=${endTime - rootCtx.rootSpanStartTime}ms`);
            }

            exporter.endSpanById(rootCtx.rootSpanId, endTime, {
                "request.duration_ms": endTime - rootCtx.rootSpanStartTime,
            }, finalOutput, rootCtx.userInput);

            await exporter.flush();
            exporter.endTrace();
        };

        api.on("gateway_stop", async () => {
            await exporter.dispose();
        });

        if (shouldHookEnabled("gateway_start")) {
            api.on("gateway_start", async (event) => {
                const now = Date.now();
                const { ctx, channelId } = getOrCreateContext("system/gateway", undefined, "gateway_start");
                const span = createSpan(ctx, channelId, "gateway_start", "gateway", now, now, {
                    "gateway.version": event.version || "unknown",
                    "gateway.working_dir": event.workingDir || process.cwd(),
                });
                await exporter.export(span);
            });
        }

        if (shouldHookEnabled("session_start")) {
            api.on("session_start", async (event, hookCtx) => {
                const rawChannelId = resolveChannelId(hookCtx, event.sessionId);
                const { ctx, channelId } = getOrCreateContext(rawChannelId, undefined, "session_start");
                const now = Date.now();
                const span = createSpan(ctx, channelId, "session_start", "entry", now, now, { "event.type": "session_start" });
                await exporter.export(span);
            });
        }

        if (shouldHookEnabled("session_end")) {
            api.on("session_end", async (event, hookCtx) => {
                const rawChannelId = resolveChannelId(hookCtx, event.sessionId);
                const { ctx, channelId } = getOrCreateContext(rawChannelId, undefined, "session_end");
                const now = Date.now();
                const span = createSpan(ctx, channelId, "session_end", "entry", now, now, {
                    "session.duration_ms": event.duration || 0,
                    "session.message_count": event.messageCount || 0,
                    "session.total_tokens": event.totalTokens || 0,
                }, undefined, { messageCount: event.messageCount, totalTokens: event.totalTokens });
                await exporter.export(span);
                endTurn(channelId);
            });
        }

        if (shouldHookEnabled("message_received")) {
            api.on("message_received", async (event, hookCtx) => {
                const rawChannelId = resolveChannelId(hookCtx, event.from || event.metadata?.senderId);
                const { ctx, channelId, isNew } = getOrCreateContext(rawChannelId, undefined, "message_received");
                const now = Date.now();
                let role = event.role;
                if (!role && event.from) {
                    role = "user";
                }
                if (role === "user" && !rawChannelId.startsWith("agent/")) {
                    lastUserChannelId = channelId;
                    lastUserTraceContext = ctx;
                    ctx.userInput = event.content;
                    if (isNew) {
                        ctx.rootSpanStartTime = now;
                        const rootSpanData = {
                            name: "openclaw_request",
                            type: "entry",
                            startTime: now,
                            attributes: {
                                "session.id": channelId,
                                "run.id": ctx.runId,
                                "turn.id": ctx.turnId,
                            },
                            input: ctx.userInput,
                            traceId: ctx.traceId,
                            spanId: ctx.rootSpanId,
                        };
                        exporter.startSpan(rootSpanData, ctx.rootSpanId);
                    }
                }
                const span = createSpan(ctx, channelId, role === "user" ? "user_message" : "message_received", "message", now, now, {
                    "message.role": role || "unknown",
                    "message.from": event.from || "unknown",
                }, event.content);
                await exporter.export(span);
            });
        }

        if (shouldHookEnabled("message_sending")) {
            api.on("message_sending", async (event, hookCtx) => {
                if (lastUserTraceContext) {
                    lastUserTraceContext.lastOutput = event.content;
                } else {
                    const rawChannelId = resolveChannelId(hookCtx, event.to);
                    const { ctx } = getOrCreateContext(rawChannelId, undefined, "message_sending");
                    ctx.lastOutput = event.content;
                }
            });
        }

        if (shouldHookEnabled("message_sent")) {
            api.on("message_sent", async (event, hookCtx) => {
                if (event.content && event.success) {
                    if (lastUserTraceContext) {
                        lastUserTraceContext.lastOutput = event.content;
                    } else {
                        const rawChannelId = resolveChannelId(hookCtx, event.to);
                        const { ctx } = getOrCreateContext(rawChannelId, undefined, "message_sent");
                        ctx.lastOutput = event.content;
                    }
                }
            });
        }

        let lastLlmInput = undefined;
        let lastLlmStartTime = undefined;
        let lastLlmSpanId = undefined;

        if (shouldHookEnabled("llm_input")) {
            api.on("llm_input", async (event, hookCtx) => {
                const rawChannelId = resolveChannelId(hookCtx);
                const { ctx } = getOrCreateContext(rawChannelId, event.runId, "llm_input");
                ctx.llmStartTime = Date.now();
                ctx.llmSpanId = generateId(16);
                const messages = [];
                if (event.systemPrompt) {
                    messages.push({ role: "system", content: event.systemPrompt });
                }
                if (event.historyMessages && event.historyMessages.length > 0) {
                    messages.push(...event.historyMessages);
                }
                if (event.prompt) {
                    messages.push({ role: "user", content: event.prompt });
                }
                ctx.llmInput = {
                    "messages": messages,
                };
                lastLlmInput = ctx.llmInput;
                lastLlmStartTime = ctx.llmStartTime;
                lastLlmSpanId = ctx.llmSpanId;
            });
        }

        if (shouldHookEnabled("llm_output")) {
            api.on("llm_output", async (event, hookCtx) => {
                const rawChannelId = resolveChannelId(hookCtx);
                const { ctx, channelId } = getOrCreateContext(rawChannelId, event.runId, "llm_output");
                const now = Date.now();
                const startTime = ctx.llmStartTime || lastLlmStartTime || now;
                if (event.assistantTexts && event.assistantTexts.length > 0) {
                    const outputText = event.assistantTexts.join("\n");
                    ctx.lastOutput = outputText;
                    if (lastUserTraceContext) {
                        lastUserTraceContext.lastOutput = outputText;
                    }
                }
                const llmInput = ctx.llmInput || lastLlmInput;
                const llmSpanId = ctx.llmSpanId || lastLlmSpanId;
                const span = createSpan(ctx, channelId, `${event.provider}/${event.model}`, "model", startTime, now, {
                    "gen_ai.system": event.provider,
                    "gen_ai.provider.name": event.provider,
                    "gen_ai.request.model": event.model,
                    "gen_ai.usage.input_tokens": event.usage?.input || 0,
                    "gen_ai.usage.output_tokens": event.usage?.output || 0,
                    "llm.usage.prompt_tokens": event.usage?.input || 0,
                    "llm.usage.completion_tokens": event.usage?.output || 0,
                    "llm.usage.total_tokens": event.usage?.total || 0,
                }, llmInput, { assistantTexts: event.assistantTexts?.slice(0, 3) });
                if (llmSpanId) {
                    span.spanId = llmSpanId;
                }
                ctx.llmStartTime = undefined;
                ctx.llmSpanId = undefined;
                ctx.llmInput = undefined;
                lastLlmInput = undefined;
                lastLlmStartTime = undefined;
                lastLlmSpanId = undefined;
                await exporter.export(span);
            });
        }

        if (shouldHookEnabled("before_tool_call")) {
            api.on("before_tool_call", async (event, hookCtx) => {
                const rawChannelId = resolveChannelId(hookCtx);
                const { ctx, channelId } = getOrCreateContext(rawChannelId, undefined, "before_tool_call");
                pendingToolCall = {
                    toolName: event.toolName,
                    toolSpanId: generateId(16),
                    toolStartTime: Date.now(),
                    toolInput: event.params,
                    traceContext: ctx,
                    channelId: channelId,
                };
            });
        }

        if (shouldHookEnabled("after_tool_call")) {
            api.on("after_tool_call", async (event, hookCtx) => {
                if (!pendingToolCall || pendingToolCall.toolName !== event.toolName) {
                    return;
                }
                const { toolName, toolSpanId, toolStartTime, toolInput, traceContext, channelId } = pendingToolCall;
                pendingToolCall = undefined;
                const now = Date.now();
                const span = createSpan(traceContext, channelId, toolName, "tool", toolStartTime, now, {
                    "tool.name": toolName,
                    "tool.duration_ms": event.durationMs || (now - toolStartTime),
                    "tool.error": event.error ? true : false,
                }, toolInput, event.error ? { error: event.error } : event.result);
                span.spanId = toolSpanId;
                await exporter.export(span);
            });
        }

        if (shouldHookEnabled("before_agent_start")) {
            api.on("before_agent_start", async (event, hookCtx) => {
                const rawChannelId = resolveChannelId(hookCtx);
                const agentId = hookCtx.agentId || event.agentId || "main";
                const { ctx, channelId } = getOrCreateContext(rawChannelId, undefined, "before_agent_start");
                if (ctx.agentSpanId) return;
                
                const now = Date.now();
                ctx.agentStartTime = now;
                ctx.agentSpanId = generateId(16);
                ctx.activeSpansCount++;

                const spanData = {
                    name: agentId,
                    type: "agent",
                    startTime: now,
                    attributes: {
                        "agent.id": agentId,
                        "session.id": channelId,
                        "run.id": ctx.runId,
                        "turn.id": ctx.turnId,
                    },
                    traceId: ctx.traceId,
                    spanId: ctx.agentSpanId,
                    parentSpanId: ctx.rootSpanId,
                };
                exporter.startSpan(spanData, ctx.agentSpanId);
            });
        }

        if (shouldHookEnabled("agent_end")) {
            api.on("agent_end", async (event, hookCtx) => {
                const rawChannelId = resolveChannelId(hookCtx);
                const { ctx, channelId } = getOrCreateContext(rawChannelId, undefined, "agent_end");
                const now = Date.now();
                if (ctx.agentSpanId) {
                    exporter.endSpanById(ctx.agentSpanId, now, {
                        "agent.duration_ms": event.durationMs || 0,
                        "agent.message_count": event.messageCount || 0,
                        "agent.tool_call_count": event.toolCallCount || 0,
                        "agent.total_tokens": event.usage?.total || 0,
                    }, { usage: event.usage, cost: event.cost });
                    ctx.agentSpanId = undefined;
                    ctx.agentStartTime = undefined;
                    ctx.activeSpansCount--;
                }

                const savedLastUserTraceContext = lastUserTraceContext;
                if (savedLastUserTraceContext) {
                    savedLastUserTraceContext.lastOutput = undefined;
                }
                const savedLastUserChannelId = lastUserChannelId;
                const originalChannelId = ctx.originalChannelId || savedLastUserChannelId || channelId;

                lastUserChannelId = undefined;
                lastUserTraceContext = undefined;

                if (savedLastUserChannelId) {
                    endTurn(savedLastUserChannelId);
                }
                if (originalChannelId && originalChannelId !== savedLastUserChannelId) {
                    endTurn(originalChannelId);
                }

                const rootCtx = savedLastUserTraceContext || ctx;
                const agentChannelId = channelId;

                // Use microtask to ensure all synchronous hook processing is finished
                Promise.resolve().then(() => {
                    finishRootSpan(rootCtx, agentChannelId);
                });
            });
        }
        api.logger.info(`[LangSmithTrace] Plugin activated (endpoint: ${config.endpoint || 'default'}, project: ${config.projectName})`);
    },
};

export default langSmithTracePlugin;
