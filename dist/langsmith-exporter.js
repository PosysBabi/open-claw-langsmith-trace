import { trace, context, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { Resource } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_INSTANCE_ID } from "@opentelemetry/semantic-conventions";
import { hostname } from "os";
import { basename } from "path";

export class LangSmithExporter {
    config;
    api;
    provider = null;
    tracer = null;
    initialized = false;
    initPromise = null;
    currentRootSpan = null;
    currentRootContext = null;
    currentAgentSpan = null;
    currentAgentContext = null;
    openSpans = new Map();

    constructor(api, config) {
        this.api = api;
        this.config = config;
    }

    async ensureInitialized() {
        if (this.initialized)
            return;
        if (this.initPromise)
            return this.initPromise;
        this.initPromise = this.initialize();
        await this.initPromise;
    }

    async initialize() {
        this.api.logger.info(`[LangSmithTrace] Initializing exporter...`);
        const instanceName = this.config.serviceName || basename(process.cwd()) || "openclaw-agent";
        const instanceId = `${instanceName}@${hostname()}:${process.pid}`;
        
        const serviceName = this.config.projectName || this.config.serviceName || "default-project";
        
        const resource = new Resource({
            [ATTR_SERVICE_NAME]: serviceName,
            [ATTR_SERVICE_INSTANCE_ID]: instanceId,
            "host.name": hostname(),
            "langsmith.project": serviceName,
        });

        // Respect user provided endpoint exactly, otherwise use default
        const endpoint = this.config.endpoint || "https://api.smith.langchain.com/v1/otel/v1/traces";

        const apiKey = this.config.apiKey;
        if (!apiKey) {
            this.api.logger.error("[LangSmithTrace] Missing required configuration: 'apiKey' must be provided");
            throw new Error("Missing apiKey for LangSmith");
        }

        const exporter = new OTLPTraceExporter({
            url: endpoint,
            headers: {
                "x-api-key": apiKey,
                "Langsmith-Project": serviceName, // Official header for project routing
            },
        });

        this.provider = new BasicTracerProvider({ resource });
        this.provider.addSpanProcessor(new BatchSpanProcessor(exporter, {
            maxQueueSize: 100,
            maxExportBatchSize: this.config.batchSize || 10,
            scheduledDelayMillis: this.config.batchInterval || 5000,
        }));
        this.provider.register();
        this.tracer = trace.getTracer("openclaw-langsmith-trace", "0.1.0");
        this.initialized = true;
        this.api.logger.info(`[LangSmithTrace] Exporter initialized for project=${serviceName}, endpoint=${endpoint}`);
    }

    startSpan(spanData, spanId) {
        this.ensureInitialized().then(() => {
            this.doStartSpan(spanData, spanId);
        }).catch(err => {
            this.api.logger.error(`[LangSmithTrace] Failed to start span: ${err}`);
        });
    }

    doStartSpan(spanData, spanId) {
        if (!this.tracer)
            return;
        
        const spanKind = this.getSpanKind(spanData.type);
        
        const isRoot = !spanData.parentSpanId;
        const isAgent = spanData.type === "agent";
        let parentContext;
        if (isRoot) {
            this.currentRootSpan = null;
            this.currentRootContext = null;
            this.currentAgentSpan = null;
            this.currentAgentContext = null;
            parentContext = context.active();
        }
        else if (isAgent) {
            parentContext = this.currentRootContext || context.active();
        }
        else {
            parentContext = this.currentAgentContext || this.currentRootContext || context.active();
        }

        const systemTagRuntime = JSON.stringify({
            language: "nodejs",
            library: "openclaw",
        });

        const attributes = {
            "openclaw.span_type": spanData.type,
            "openclaw.system_tag_runtime": systemTagRuntime,
            ...this.flattenAttributes(spanData.attributes),
        };

        const span = this.tracer.startSpan(spanData.name, {
            kind: spanKind,
            startTime: spanData.startTime,
            attributes: attributes,
        }, parentContext);

        if (isRoot) {
            this.currentRootSpan = span;
            this.currentRootContext = trace.setSpan(context.active(), span);
        }
        if (isAgent) {
            this.currentAgentSpan = span;
            this.currentAgentContext = trace.setSpan(this.currentRootContext || context.active(), span);
        }
        
        this.setSpanInputOutput(span, spanData);
        span.setAttribute("langsmith.span.kind", this.getLangSmithSpanKind(spanData.type));
        this.openSpans.set(spanId, span);
    }

    endSpanById(spanId, endTime, additionalAttrs, output, input) {
        const span = this.openSpans.get(spanId);
        if (!span) {
            return;
        }

        if (additionalAttrs) {
            for (const [key, value] of Object.entries(additionalAttrs)) {
                if (value !== undefined && value !== null) {
                    span.setAttribute(key, value);
                }
            }
        }
        
        if (input !== undefined) {
             const inputStr = typeof input === "string" ? input : JSON.stringify(input);
             span.setAttribute("input.value", inputStr.substring(0, 3200000));
        }

        if (output !== undefined) {
            const outputStr = typeof output === "string" ? output : JSON.stringify(output);
            span.setAttribute("output.value", outputStr.substring(0, 3200000));
        }
        
        span.setStatus({ code: SpanStatusCode.OK });
        span.end(endTime);
        this.openSpans.delete(spanId);
    }

    async export(spanData) {
        await this.ensureInitialized();
        if (!this.tracer) return;

        const spanKind = this.getSpanKind(spanData.type);
        const isRoot = !spanData.parentSpanId;
        const isAgent = spanData.type === "agent";
        let parentContext;

        if (isRoot) {
            this.currentRootSpan = null;
            this.currentRootContext = null;
            parentContext = context.active();
        } else if (isAgent) {
            parentContext = this.currentRootContext || context.active();
        } else {
            parentContext = this.currentAgentContext || this.currentRootContext || context.active();
        }

        const systemTagRuntime = JSON.stringify({
            language: "nodejs",
            library: "openclaw",
        });

        const span = this.tracer.startSpan(spanData.name, {
            kind: spanKind,
            startTime: spanData.startTime,
            attributes: {
                "openclaw.span_type": spanData.type,
                "openclaw.system_tag_runtime": systemTagRuntime,
                ...this.flattenAttributes(spanData.attributes),
            },
        }, parentContext);

        if (isRoot) {
            this.currentRootSpan = span;
            this.currentRootContext = trace.setSpan(context.active(), span);
        }

        this.setSpanInputOutput(span, spanData);
        span.setAttribute("langsmith.span.kind", this.getLangSmithSpanKind(spanData.type));
        
        const hasError = spanData.attributes["error"] === true || spanData.attributes["tool.error"] === true;
        span.setStatus({ code: hasError ? SpanStatusCode.ERROR : SpanStatusCode.OK });
        span.end(spanData.endTime || Date.now());
    }

    setSpanInputOutput(span, spanData) {
        if (spanData.input !== undefined) {
            const inputStr = typeof spanData.input === "string" ? spanData.input : JSON.stringify(spanData.input);
            span.setAttribute("input.value", inputStr.substring(0, 3200000));
        }
        if (spanData.output !== undefined) {
            const outputStr = typeof spanData.output === "string" ? spanData.output : JSON.stringify(spanData.output);
            span.setAttribute("output.value", outputStr.substring(0, 3200000));
        }
    }
    
    endTrace() {
        this.currentRootSpan = null;
        this.currentRootContext = null;
        this.currentAgentSpan = null;
        this.currentAgentContext = null;
        this.openSpans.clear();
    }

    getLangSmithSpanKind(openClawType) {
        const mapping = {
            "model": "llm",
            "tool": "tool",
            "agent": "chain",
            "entry": "chain",
            "gateway": "chain"
        };
        return mapping[openClawType] || "chain";
    }

    getSpanKind(type) {
        switch (type) {
            case "entry":
            case "gateway":
                return SpanKind.SERVER;
            case "model":
                return SpanKind.CLIENT;
            case "tool":
                return SpanKind.CLIENT;
            default:
                return SpanKind.INTERNAL;
        }
    }

    flattenAttributes(attrs) {
        const result = {};
        for (const [key, value] of Object.entries(attrs)) {
            if (value !== undefined && value !== null) {
                result[key] = value;
            }
        }
        return result;
    }

    async flush() {
        if (this.provider) {
            await this.provider.forceFlush();
        }
    }

    async dispose() {
        if (this.provider) {
            await this.provider.shutdown();
            this.initialized = false;
        }
    }
}
