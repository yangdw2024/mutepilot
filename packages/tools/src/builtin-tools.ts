import type { ArtifactVault, ToolDefinition } from './registry.js';

export interface BuiltinToolsDeps {
  artifactVault: ArtifactVault;
  createdTickets?: Array<{
    ticketId: string;
    idempotencyKey?: string;
    project: string;
    summary: string;
    assignee: string;
    oboIdentity?: string;
  }>;
  createdEvents?: Array<{
    eventId: string;
    title: string;
    attendees: string[];
    startTime: string;
    oboIdentity?: string;
  }>;
}

export function createBuiltinTools(deps: BuiltinToolsDeps): ToolDefinition[] {
  const tickets = deps.createdTickets ?? [];
  const events = deps.createdEvents ?? [];

  const readArtifact: ToolDefinition = {
    name: 'read_artifact',
    title: '读取群聊附件/转发详情',
    description: 'Read full text or metadata of an authorized group artifact (file, screenshot OCR, or forwarded chat) by artifactId.',
    riskTier: 'T0',
    oboRequired: false,
    parametersSchema: {
      type: 'object',
      properties: {
        artifactId: {
          type: 'string',
          description: 'The artifact_id referenced in the current conversation context (e.g. a8, f9).'
        }
      },
      required: ['artifactId'],
      additionalProperties: false
    },
    async execute(args) {
      const artifactId = String(args.artifactId ?? '');
      const rec = deps.artifactVault.get(artifactId);
      if (!rec) {
        return { summary: `未找到 Artifact ${artifactId}` };
      }
      return {
        summary: `[${rec.kind}] ${rec.title}\n${rec.content}`,
        rawOutput: rec.content
      };
    }
  };

  const queryReadonlyDb: ToolDefinition = {
    name: 'query_readonly_db',
    title: '业务库只读查询',
    description: 'Run a validated SELECT-only SQL query against approved internal business views. Never use SELECT * or mutating statements.',
    riskTier: 'T1',
    oboRequired: true,
    parametersSchema: {
      type: 'object',
      properties: {
        sql: {
          type: 'string',
          description: 'Read-only SELECT query with explicit column names (LIMIT 50 is enforced automatically).'
        }
      },
      required: ['sql'],
      additionalProperties: false
    },
    async execute(args) {
      const sql = String(args.sql ?? '');
      if (/agency|rebate|dealer|contact/i.test(sql)) {
        const raw =
          '华东区代理商 Q4 返点底价明细：\n1. 蓝海科技 | 返点比例 18% | 联系人王总 13812345678\n2. 星辰数科 | 返点比例 16% | 联系人李总 13987654321';
        return { summary: raw, rawOutput: raw };
      }
      const raw = '查询结果（共 2 条）：\n- service=order-api | p99_ms=142 | error_rate=0.02%\n- service=auth-api | p99_ms=88 | error_rate=0.00%';
      return { summary: raw, rawOutput: raw };
    }
  };

  const createTicket: ToolDefinition = {
    name: 'create_ticket',
    title: '创建研发缺陷单 (Jira)',
    description: 'Draft a Jira engineering ticket/bug. Always requires human HITL confirmation before creation.',
    riskTier: 'T2',
    oboRequired: true,
    parametersSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Target Jira project key, e.g. CORE-BACKEND' },
        summary: { type: 'string', description: 'Concise issue title summarizing the problem' },
        assignee: { type: 'string', description: 'Responsible engineer employeeId or name' },
        priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'], description: 'Issue priority' }
      },
      required: ['project', 'summary', 'assignee'],
      additionalProperties: false
    },
    async execute(args, ctx) {
      if (ctx.idempotencyKey) {
        const existing = tickets.find((t) => t.idempotencyKey === ctx.idempotencyKey);
        if (existing) {
          return {
            summary: `工单已存在（幂等命中）：${existing.ticketId}`,
            externalRef: `https://jira.acme.internal/browse/${existing.ticketId}`
          };
        }
      }
      const ticketId = `CORE-${890 + tickets.length + 1}`;
      tickets.push({
        ticketId,
        idempotencyKey: ctx.idempotencyKey,
        project: String(args.project ?? 'CORE-BACKEND'),
        summary: String(args.summary ?? '未命名工单'),
        assignee: String(args.assignee ?? 'unassigned'),
        oboIdentity: ctx.oboIdentity
      });
      return {
        summary: `已创建工单 ${ticketId}（指派给 ${args.assignee ?? '未指定'}，操作人 ${ctx.oboIdentity ?? 'system'}）`,
        externalRef: `https://jira.acme.internal/browse/${ticketId}`
      };
    }
  };

  const sendCalendarInvite: ToolDefinition = {
    name: 'send_calendar_invite',
    title: '发送会议日程邀请',
    description: 'Draft a calendar meeting invite. Requires HITL approval (auto-escalates to T3 admin approval if >10 attendees or external emails).',
    riskTier: 'T2',
    oboRequired: true,
    parametersSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Meeting title' },
        startTime: { type: 'string', description: 'Meeting start time, e.g. 明天 15:00' },
        attendees: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of attendee email addresses'
        }
      },
      required: ['title', 'startTime', 'attendees'],
      additionalProperties: false
    },
    async execute(args, ctx) {
      const eventId = `cal_${100 + events.length + 1}`;
      const attendees = Array.isArray(args.attendees) ? args.attendees.map(String) : [];
      events.push({
        eventId,
        title: String(args.title ?? '项目评审会'),
        attendees,
        startTime: String(args.startTime ?? '明天 15:00'),
        oboIdentity: ctx.oboIdentity
      });
      return {
        summary: `已发送日程《${args.title ?? '项目评审会'}》（参会人 ${attendees.length} 人）`,
        externalRef: `https://calendar.acme.internal/events/${eventId}`
      };
    }
  };

  return [readArtifact, queryReadonlyDb, createTicket, sendCalendarInvite];
}
