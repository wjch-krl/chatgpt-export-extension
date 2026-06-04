const TOP_LEVEL_KEYS = [
  "conversation_id",
  "conversation_template_id",
  "create_time",
  "current_node",
  "default_model_slug",
  "id",
  "is_archived",
  "is_do_not_remember",
  "is_read_only",
  "is_starred",
  "is_study_mode",
  "mapping",
  "memory_scope",
  "pinned_time",
  "plugin_ids",
  "title",
  "update_time",
  "voice"
];

export function normalizeConversation(input) {
  const id = input?.id ?? input?.conversation_id;
  const createTime = normalizeNumber(input?.create_time);
  const updateTime = normalizeNumber(input?.update_time) ?? createTime;

  return {
    conversation_id: input?.conversation_id ?? id ?? null,
    conversation_template_id: input?.conversation_template_id ?? null,
    create_time: createTime,
    current_node: input?.current_node ?? null,
    default_model_slug: input?.default_model_slug ?? null,
    id: id ?? null,
    is_archived: input?.is_archived ?? false,
    is_do_not_remember: input?.is_do_not_remember ?? false,
    is_read_only: input?.is_read_only ?? null,
    is_starred: input?.is_starred ?? null,
    is_study_mode: input?.is_study_mode ?? false,
    mapping: normalizeMapping(input?.mapping),
    memory_scope: input?.memory_scope ?? null,
    pinned_time: normalizeNumber(input?.pinned_time),
    plugin_ids: input?.plugin_ids ?? null,
    title: input?.title ?? "New chat",
    update_time: updateTime,
    voice: input?.voice ?? null
  };
}

export function sortConversations(conversations) {
  return [...conversations].sort((left, right) => {
    const rightTime = right.update_time ?? right.create_time ?? 0;
    const leftTime = left.update_time ?? left.create_time ?? 0;
    return rightTime - leftTime;
  });
}

export function validateConversations(conversations) {
  const errors = [];

  if (!Array.isArray(conversations)) {
    return ["conversations.json must contain an array"];
  }

  conversations.forEach((conversation, index) => {
    for (const key of ["id", "conversation_id", "title", "create_time", "update_time", "current_node", "mapping"]) {
      if (!(key in conversation)) {
        errors.push(`conversation[${index}] is missing ${key}`);
      }
    }

    if (!conversation.id || !conversation.conversation_id) {
      errors.push(`conversation[${index}] has an empty id`);
    }

    if (!conversation.mapping || typeof conversation.mapping !== "object" || Array.isArray(conversation.mapping)) {
      errors.push(`conversation[${index}].mapping must be an object`);
      return;
    }

    for (const [nodeId, node] of Object.entries(conversation.mapping)) {
      if (!node || typeof node !== "object" || Array.isArray(node)) {
        errors.push(`conversation[${index}].mapping[${nodeId}] must be an object`);
        continue;
      }

      for (const key of ["id", "message", "parent"]) {
        if (!(key in node)) {
          errors.push(`conversation[${index}].mapping[${nodeId}] is missing ${key}`);
        }
      }
    }
  });

  return errors;
}

export function exportTopLevelKeys() {
  return [...TOP_LEVEL_KEYS];
}

function normalizeMapping(mapping) {
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) {
    return {};
  }

  const normalized = {};
  for (const [nodeId, node] of Object.entries(mapping)) {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      continue;
    }

    const normalizedNode = {
      id: node.id ?? nodeId,
      message: node.message ?? null,
      parent: node.parent ?? null
    };

    if (Object.prototype.hasOwnProperty.call(node, "children")) {
      normalizedNode.children = Array.isArray(node.children) ? [...node.children] : node.children;
    }

    normalized[nodeId] = normalizedNode;
  }

  return normalized;
}

function normalizeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

