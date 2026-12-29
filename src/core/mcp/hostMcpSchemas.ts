import {
  MCP_MESSAGES_DEFAULT_LIMIT,
  MCP_MESSAGES_DEFAULT_MAX_CHARS,
  MCP_MESSAGES_MAX_CHARS,
  MCP_MESSAGES_MAX_LIMIT
} from '../services/SessionReferenceService'
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT } from './hostMcpTypes'

const WORKTREE_BINDING_SCHEMA = {
  description:
    'Optional Git worktree binding (Git projects only). Use { "mode": "create", "branch"?: string, "baseRef"?: string } to create a new isolated worktree (enforcing the per-project managed limit), or { "mode": "existing", "worktreePath": string } to attach to an existing registered worktree.',
  oneOf: [
    {
      type: 'object',
      properties: {
        mode: { type: 'string', const: 'create' },
        branch: {
          type: 'string',
          description: 'Optional new branch name. Auto-generated (wt/<slug>-<4hex>) when omitted.'
        },
        baseRef: {
          type: 'string',
          description: 'Optional base git ref to branch from (defaults to HEAD).'
        }
      },
      required: ['mode'],
      additionalProperties: false
    },
    {
      type: 'object',
      properties: {
        mode: { type: 'string', const: 'existing' },
        worktreePath: {
          type: 'string',
          description:
            'Absolute path of an existing registered worktree (obtained from list_worktrees).'
        }
      },
      required: ['mode', 'worktreePath'],
      additionalProperties: false
    }
  ]
} as const

const PROMPT_INPUT_SCHEMA = {
  oneOf: [
    { type: 'string' },
    {
      type: 'array',
      items: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text']
      }
    }
  ]
} as const

export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'create_session',
    title: 'Create Patchbay Session',
    description:
      'Create a new independent top-level session in Patchbay and optionally submit an initial prompt immediately (runs asynchronously in the background). Defaults to the calling session\'s project and the target project\'s default engine, model, and mode.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Optional user-visible session title. Auto-derived from prompt when omitted.'
        },
        prompt: {
          description:
            'Optional initial prompt to send immediately after creation. Accepts either a string or an array of { "text": "..." } items.',
          ...PROMPT_INPUT_SCHEMA
        },
        projectId: {
          type: 'string',
          description: 'Optional target Patchbay project ID. Defaults to the current session\'s project.'
        },
        engine: {
          type: 'string',
          enum: ['agy', 'codex', 'workbuddy'],
          description: 'Optional agent engine ("agy", "codex", or "workbuddy"). Defaults to the target project default.'
        },
        model: {
          type: 'string',
          description:
            'Optional model ID (or "flash_lite" / "flash" / "pro" alias for agy). Defaults to the target project default.'
        },
        mode: {
          type: 'string',
          enum: ['read-only', 'approve-edits', 'auto', 'turbo'],
          description:
            'Optional permission mode. Defaults to the target project default. Cannot escalate above calling session privilege.'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional tags to attach to the new session.'
        },
        groupId: {
          type: 'string',
          description: 'Optional session group ID within the target project.'
        },
        worktree: WORKTREE_BINDING_SCHEMA
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'list_sessions',
    title: 'List Patchbay Sessions',
    description:
      'List visible top-level Patchbay sessions (most recently active first) along with matching single-layer session groups. Defaults to the current project unless projectId or allProjects is specified.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Filter sessions and session groups to a specific project ID.'
        },
        allProjects: {
          type: 'boolean',
          description: 'If true, list sessions and session groups across all Patchbay projects.'
        },
        includeArchived: {
          type: 'boolean',
          description: 'If true, include archived sessions and archived session groups (default false).'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only return sessions containing all listed tags.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum number of sessions to return (default 20, max 100).'
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'get_session',
    title: 'Get Patchbay Session',
    description:
      'Read metadata, live run state, pending approvals count, and message summary for a Patchbay session. Defaults to the calling session when sessionId is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Target Patchbay session ID (defaults to current session).'
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'get_session_messages',
    title: 'Get Patchbay Session Messages',
    description:
      'Read canonical dialogue messages (user, assistant, checkpoint) from a Patchbay session with 0-based offset/limit pagination or keyword search. Use this to inspect omitted or truncated turns of referenced sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Target Patchbay session ID (defaults to current session).'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: '0-based message offset (matches <omitted_turns_index> offsets, default 0).'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MCP_MESSAGES_MAX_LIMIT,
          description: `Maximum number of messages to return (default ${MCP_MESSAGES_DEFAULT_LIMIT}, max ${MCP_MESSAGES_MAX_LIMIT}).`
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive space-separated AND keywords to filter matching messages.'
        },
        includeToolSummaries: {
          type: 'boolean',
          description: 'If true, include compact tool call names, args, and output previews (default false).'
        },
        maxCharsPerMessage: {
          type: 'integer',
          minimum: 200,
          maximum: MCP_MESSAGES_MAX_CHARS,
          description: `Maximum characters per message body (default ${MCP_MESSAGES_DEFAULT_MAX_CHARS}, max ${MCP_MESSAGES_MAX_CHARS}).`
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'search_sessions',
    title: 'Search Patchbay Sessions',
    description:
      'Full-text search across Patchbay session messages using SQLite FTS5. Searches across all projects by default unless projectId is specified, and returns compact snippets with sessionId and messageIndex for follow-up inspection via get_session_messages.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query (space-separated keywords, supports quotes and case-insensitive matching).'
        },
        projectId: {
          type: 'string',
          description: 'Optional project ID to scope the search to a single project.'
        },
        engine: {
          type: 'string',
          enum: ['agy', 'codex', 'workbuddy'],
          description: 'Optional engine filter ("agy", "codex", or "workbuddy").'
        },
        includeArchived: {
          type: 'boolean',
          description: 'If true, include archived sessions (default false).'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SEARCH_LIMIT,
          description: `Maximum number of hits to return (default ${DEFAULT_SEARCH_LIMIT}, max ${MAX_SEARCH_LIMIT}).`
        }
      },
      required: ['query'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'update_session',
    title: 'Update Patchbay Session',
    description:
      'Update user-editable metadata on a Patchbay session (title, pinned, archived, tags, or groupId). Defaults to the calling session when sessionId is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Target Patchbay session ID (defaults to current session).'
        },
        title: { type: 'string', description: 'New session title.' },
        pinned: { type: 'boolean', description: 'Pin or unpin the session.' },
        archived: { type: 'boolean', description: 'Archive (true) or restore (false) the session.' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Replace visible tags on the session.'
        },
        groupId: {
          type: ['string', 'null'],
          description: 'Active (non-archived) session group ID within the session\'s project, or empty string / null to clear.'
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'send_session_prompt',
    title: 'Send Prompt to Patchbay Session',
    description:
      'Send a follow-up prompt asynchronously to another idle Patchbay session, or steer an active running turn when steer is true. Cannot target the calling session itself.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Target Patchbay session ID (must differ from the calling session).'
        },
        prompt: {
          description:
            'Prompt text to send. Accepts either a string or an array of { "text": "..." } items.',
          ...PROMPT_INPUT_SCHEMA
        },
        mode: {
          type: 'string',
          enum: ['read-only', 'approve-edits', 'auto', 'turbo'],
          description:
            'Optional permission mode override (clamped so it never escalates above calling session privilege).'
        },
        model: {
          type: 'string',
          description: 'Optional model ID override (supports agy tier aliases "flash_lite" / "flash" / "pro").'
        },
        steer: {
          type: 'boolean',
          description:
            'When true and the target session has an active turn on a steer-capable engine, inject the prompt as mid-turn steer instead of rejecting as busy.'
        }
      },
      required: ['sessionId', 'prompt'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'fork_session',
    title: 'Fork Patchbay Session',
    description:
      'Fork an existing Patchbay session into a new independent branch (at a specific message or the latest message), optionally switching engine or binding a Git worktree, and optionally submitting an initial prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        sourceSessionId: {
          type: 'string',
          description: 'Source Patchbay session ID to fork from (defaults to the current session).'
        },
        upToMessageId: {
          type: 'string',
          description: 'Optional message ID to fork at. Defaults to the latest message in the source session.'
        },
        title: {
          type: 'string',
          description: 'Optional title for the forked session.'
        },
        targetEngine: {
          type: 'string',
          enum: ['agy', 'codex', 'workbuddy'],
          description: 'Optional target engine for the forked session (defaults to source session engine).'
        },
        mode: {
          type: 'string',
          enum: ['read-only', 'approve-edits', 'auto', 'turbo'],
          description:
            'Optional permission mode for the forked session (clamped so it never escalates above calling session privilege).'
        },
        worktree: WORKTREE_BINDING_SCHEMA,
        prompt: {
          description: 'Optional initial prompt to submit asynchronously to the newly forked session.',
          ...PROMPT_INPUT_SCHEMA
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'list_projects',
    title: 'List Patchbay Projects',
    description:
      'List all projects and single-layer project groups configured in Patchbay along with groupId, sortOrder, default engine, model, and mode.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'create_project',
    title: 'Register Patchbay Project',
    description:
      'Register an existing local directory as a Patchbay project (auto-detects Git/SVN/none VCS and refreshes the sidebar live). Idempotent by normalized rootPath: if the directory is already registered, returns the existing project without modifying its settings. Local desktop only; never creates directories, rejects UNC/network paths, filesystem roots, and Patchbay internal data paths.',
    inputSchema: {
      type: 'object',
      properties: {
        rootPath: {
          type: 'string',
          description:
            'Absolute path to an existing local directory on disk (must already exist; no UNC paths or drive/filesystem roots).'
        },
        name: {
          type: 'string',
          description: 'Optional display name for the project (defaults to directory basename).'
        },
        groupId: {
          type: ['string', 'null'],
          description:
            'Optional existing project group ID, or empty string / null to keep ungrouped.'
        },
        defaultEngine: {
          type: 'string',
          enum: ['agy', 'codex', 'workbuddy'],
          description:
            'Optional default agent engine for new sessions in this project (defaults to global default).'
        },
        defaultModel: {
          type: ['string', 'null'],
          description:
            'Optional default model ID (supports agy tier aliases when model catalog is cached), or empty string / null to inherit default.'
        },
        defaultMode: {
          type: ['string', 'null'],
          enum: ['read-only', 'approve-edits', 'auto', 'turbo', null],
          description:
            'Optional default permission mode for new sessions (clamped so it never escalates above calling session privilege).'
        }
      },
      required: ['rootPath'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'manage_project_groups',
    title: 'Manage Patchbay Project Groups',
    description:
      'Create, update (name, hex color, collapsed, sortOrder), or reorder single-layer project groups in Patchbay. Non-destructive (group deletion is UI-only). Changes refresh the UI immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'update', 'reorder'],
          description: 'Action to perform: "create", "update", or "reorder".'
        },
        groupId: {
          type: 'string',
          description: 'Target project group ID (required for action="update").'
        },
        name: {
          type: 'string',
          description: 'Group display name (required for "create", optional for "update").'
        },
        color: {
          type: 'string',
          description: 'Hex color string in #RRGGBB format (e.g. "#4f8cff").'
        },
        collapsed: {
          type: 'boolean',
          description: 'Whether the group is collapsed in the sidebar.'
        },
        sortOrder: {
          type: 'integer',
          minimum: 0,
          description: 'Explicit sortOrder integer (optional for "update").'
        },
        orderedIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ordered list of project group IDs (required for action="reorder").'
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'update_project',
    title: 'Update Patchbay Project',
    description:
      'Update non-destructive metadata on a Patchbay project (name, groupId, sortOrder, defaultEngine, defaultModel, defaultMode) or batch-assign/reorder multiple projects into groups in one call. Cannot delete projects; to change a project\'s rootPath, use relocate_project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Target project ID for single-project updates (omit when using batch assignments).'
        },
        name: { type: 'string', description: 'New display name for the project.' },
        groupId: {
          type: ['string', 'null'],
          description: 'Project group ID, or empty string / null to move to ungrouped.'
        },
        sortOrder: {
          type: 'integer',
          minimum: 0,
          description: 'Sort order within its group.'
        },
        defaultEngine: {
          type: 'string',
          enum: ['agy', 'codex', 'workbuddy'],
          description: 'Default agent engine for new sessions in this project.'
        },
        defaultModel: {
          type: ['string', 'null'],
          description: 'Default model ID for new sessions, or empty string / null to clear.'
        },
        defaultMode: {
          type: ['string', 'null'],
          enum: ['read-only', 'approve-edits', 'auto', 'turbo', null],
          description: 'Default permission mode for new sessions, or null to inherit global default.'
        },
        assignments: {
          type: 'array',
          description:
            'Optional batch group/order assignments: array of { projectId, groupId, sortOrder? } applied atomically.',
          items: {
            type: 'object',
            properties: {
              projectId: { type: 'string' },
              groupId: { type: ['string', 'null'] },
              sortOrder: { type: 'integer', minimum: 0 }
            },
            required: ['projectId', 'groupId'],
            additionalProperties: false
          }
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'relocate_project',
    title: 'Relocate Patchbay Project Path',
    description:
      'Change an existing Patchbay project\'s rootPath to another existing local directory (re-detects Git/SVN/none VCS, closes idle adapter sessions and optionally terminals, updates recent projects, and refreshes the UI live). Local desktop only; never moves or creates folders on disk; rejects UNC/network paths, filesystem roots, Patchbay internal data paths, paths already bound to another project, and projects with active sessions (including the calling session\'s own project).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Target Patchbay project ID to relocate (required).'
        },
        rootPath: {
          type: 'string',
          description:
            'New absolute path to an existing local directory on disk (must already exist; no UNC paths or drive/filesystem roots).'
        },
        closeTerminals: {
          type: 'boolean',
          description:
            'Whether to close existing persistent terminals bound to this project when path changes (default true).'
        },
        syncProjectName: {
          type: 'boolean',
          description:
            'Whether to also rename the project to the new directory basename (default false).'
        },
        resetExternalSessions: {
          type: 'boolean',
          description:
            'Whether to clear persisted externalSessionId on project sessions so future turns start fresh in the new directory (default false).'
        }
      },
      required: ['projectId', 'rootPath'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'manage_session_groups',
    title: 'Manage Patchbay Session Groups',
    description:
      'Create, update (name, collapsed, archived, sortOrder), or reorder single-layer session groups within a project. Non-destructive (group deletion is UI-only). Changes refresh the UI immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'update', 'reorder'],
          description: 'Action to perform: "create", "update", or "reorder".'
        },
        projectId: {
          type: 'string',
          description:
            'Target project ID for "create" or "reorder" (defaults to current session\'s project).'
        },
        groupId: {
          type: 'string',
          description: 'Target session group ID (required for action="update").'
        },
        name: {
          type: 'string',
          description: 'Session group display name (required for "create", optional for "update").'
        },
        collapsed: {
          type: 'boolean',
          description: 'Whether the session group is collapsed in the sidebar.'
        },
        archived: {
          type: 'boolean',
          description:
            'Archive (true) or restore (false) the session group (requires all member sessions to be archived first).'
        },
        sortOrder: {
          type: 'integer',
          minimum: 0,
          description: 'Explicit sortOrder integer (optional for "update").'
        },
        orderedIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ordered list of session group IDs within the project (required for action="reorder").'
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'list_worktrees',
    title: 'List Git Worktrees',
    description:
      'List Git worktrees (main repository and linked worktrees) for a Patchbay Git project, including branch, status, and bound Patchbay session IDs. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Optional target Patchbay project ID. Defaults to the current session\'s project.'
        },
        includeStatus: {
          type: 'boolean',
          description:
            'Whether to inspect dirty file count, ahead/behind counts, and merge status for each worktree (default true).'
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'get_session_review',
    title: 'Get Patchbay Session Review Context',
    description:
      'Inspect read-only review state for a Patchbay session: modified file diff summary (counts, statuses, external conflicts), handoff documents (with optional bounded content read), and parent/child session lineage.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Target Patchbay session ID (defaults to current session).'
        },
        includeDiffs: {
          type: 'boolean',
          description: 'Include session file diff summaries (default true).'
        },
        includeHandoffs: {
          type: 'boolean',
          description: 'Include handoff document list (default true).'
        },
        includeLineage: {
          type: 'boolean',
          description: 'Include parent and child session lineage (default true).'
        },
        handoffFileName: {
          type: 'string',
          description:
            'Optional handoff file name (from handoffs list) to read its Markdown content (bounded to 32,000 chars).'
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'get_engine_status',
    title: 'Get Engine Models, Quotas & Usage',
    description:
      'Read cached (or refreshed on demand) model catalogs and rate-limit quota snapshots for Patchbay engines ("agy" / "codex" / "workbuddy"), plus token usage summary for a session.',
    inputSchema: {
      type: 'object',
      properties: {
        engine: {
          type: 'string',
          enum: ['agy', 'codex', 'workbuddy'],
          description: 'Optional filter for a single engine; omit to inspect all engines ("agy", "codex", and "workbuddy").'
        },
        refreshModels: {
          type: 'boolean',
          description: 'If true, trigger live CLI model discovery instead of using cached models (default false).'
        },
        refreshQuotas: {
          type: 'boolean',
          description: 'If true, trigger live CLI quota probe instead of using cached snapshots (default false).'
        },
        sessionId: {
          type: 'string',
          description: 'Optional session ID for usage summary (defaults to current session).'
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  }
] as const
