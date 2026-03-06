export function generateId(length = 16) {
    const chars = "0123456789abcdef";
    let result = "";
    for (let i = 0; i < length; i++) {
        result += chars[Math.floor(Math.random() * chars.length)];
    }
    return result;
}

export function normalizeChannelId(input, defaultPlatform = "system") {
    if (!input || input === "unknown") {
        return `${defaultPlatform}/unknown`;
    }
    if (input.includes("/")) {
        return input;
    }
    const prefix = input.split(/[_:]/)[0];
    switch (prefix) {
        case "ou":
        case "oc":
        case "og":
            return `feishu/${input}`;
        case "user":
        case "chat":
            return `feishu/${input.slice(prefix.length + 1)}`;
        case "agent":
            return `agent/${input.slice(6)}`;
        default:
            return `${defaultPlatform}/${input}`;
    }
}

export function resolveChannelId(ctx, eventFrom, defaultValue = "system/unknown") {
    if (ctx.conversationId && /^(user|chat):/.test(ctx.conversationId)) {
        return normalizeChannelId(ctx.conversationId);
    }
    if (eventFrom && /^feishu:/.test(eventFrom)) {
        const platformId = eventFrom.slice(7);
        return `feishu/${platformId}`;
    }
    if (ctx.channelId && /^feishu\/(ou|oc|og)_/.test(ctx.channelId)) {
        return ctx.channelId;
    }
    const raw = ctx.sessionKey || ctx.channelId || eventFrom || defaultValue;
    return normalizeChannelId(raw);
}
