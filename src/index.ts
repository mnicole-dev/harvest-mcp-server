#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const API_BASE = 'https://api.harvestapp.com/api/v2';

function getCredentials(): { token: string; accountId: string } {
  const token = process.env['HARVEST_ACCESS_TOKEN'];
  const accountId = process.env['HARVEST_ACCOUNT_ID'];
  if (!token) throw new Error('HARVEST_ACCESS_TOKEN environment variable is required');
  if (!accountId) throw new Error('HARVEST_ACCOUNT_ID environment variable is required');
  return { token, accountId };
}

async function harvestFetch(
  path: string,
  options?: RequestInit & { params?: Record<string, string> },
): Promise<Response> {
  const { token, accountId } = getCredentials();
  let url = `${API_BASE}${path}`;
  if (options?.params) {
    const qs = new URLSearchParams(options.params).toString();
    if (qs) url += `?${qs}`;
  }
  const { params: _, ...fetchOptions } = options ?? {};
  return fetch(url, {
    ...fetchOptions,
    headers: {
      Authorization: `Bearer ${token}`,
      'Harvest-Account-Id': accountId,
      'User-Agent': 'harvest-mcp-server',
      'Content-Type': 'application/json',
      ...fetchOptions?.headers,
    },
  });
}

async function assertOk(resp: Response, action: string): Promise<unknown> {
  if (resp.ok) {
    if (resp.status === 200 || resp.status === 201) return resp.json();
    return {};
  }
  const body = await resp.text();
  throw new Error(`${action} failed (${resp.status}): ${body}`);
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// ── Server ─────────────────────────────────────────────────

const server = new McpServer({
  name: 'harvest-mcp-server',
  version: '1.0.0',
});

// ── Time Entries ───────────────────────────────────────────

server.tool(
  'list-time-entries',
  'List time entries with optional filters (date range, project, user, task). Returns the most recent entries.',
  {
    from: z.string().optional().describe('Start date (YYYY-MM-DD). Defaults to today.'),
    to: z.string().optional().describe('End date (YYYY-MM-DD). Defaults to today.'),
    projectId: z.number().optional().describe('Filter by project ID'),
    taskId: z.number().optional().describe('Filter by task ID'),
    userId: z.number().optional().describe('Filter by user ID'),
    isBilled: z.boolean().optional().describe('Filter by invoiced status'),
    isRunning: z.boolean().optional().describe('Filter by running timer status'),
    perPage: z.number().min(1).max(2000).default(100).describe('Results per page'),
  },
  async (params) => {
    const qp: Record<string, string> = {};
    qp['from'] = params.from ?? today();
    qp['to'] = params.to ?? today();
    if (params.projectId) qp['project_id'] = String(params.projectId);
    if (params.taskId) qp['task_id'] = String(params.taskId);
    if (params.userId) qp['user_id'] = String(params.userId);
    if (params.isBilled !== undefined) qp['is_billed'] = String(params.isBilled);
    if (params.isRunning !== undefined) qp['is_running'] = String(params.isRunning);
    qp['per_page'] = String(params.perPage);

    const resp = await harvestFetch('/time_entries', { params: qp });
    const data = (await assertOk(resp, 'List time entries')) as {
      time_entries: Array<{
        id: number;
        spent_date: string;
        hours: number;
        notes: string | null;
        is_running: boolean;
        project: { id: number; name: string };
        task: { id: number; name: string };
        user: { id: number; name: string };
      }>;
      total_entries: number;
    };

    if (data.time_entries.length === 0) return textResult('No time entries found.');

    const lines = data.time_entries.map((e) => {
      const running = e.is_running ? ' [RUNNING]' : '';
      const notes = e.notes ? ` — ${e.notes}` : '';
      return `- **${e.spent_date}** | ${e.hours}h | ${e.project.name} > ${e.task.name}${notes}${running} (id: ${e.id})`;
    });
    lines.push(`\n_Total: ${data.total_entries} entries_`);
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'get-time-entry',
  'Retrieve a single time entry by ID.',
  {
    timeEntryId: z.number().describe('Time entry ID'),
  },
  async ({ timeEntryId }) => {
    const resp = await harvestFetch(`/time_entries/${timeEntryId}`);
    const e = (await assertOk(resp, 'Get time entry')) as {
      id: number;
      spent_date: string;
      hours: number;
      notes: string | null;
      is_running: boolean;
      started_time: string | null;
      ended_time: string | null;
      project: { id: number; name: string };
      task: { id: number; name: string };
      user: { id: number; name: string };
      created_at: string;
      updated_at: string;
    };
    const running = e.is_running ? ' [RUNNING]' : '';
    const notes = e.notes ? `\nNotes: ${e.notes}` : '';
    const times =
      e.started_time && e.ended_time
        ? `\nTime: ${e.started_time} → ${e.ended_time}`
        : '';
    return textResult(
      `**${e.project.name} > ${e.task.name}**\nDate: ${e.spent_date}\nHours: ${e.hours}h${running}${times}${notes}\nUser: ${e.user.name}\nID: ${e.id}`,
    );
  },
);

server.tool(
  'create-time-entry',
  'Create a new time entry (log hours for a project/task on a date).',
  {
    projectId: z.number().describe('Project ID'),
    taskId: z.number().describe('Task ID'),
    spentDate: z.string().default('today').describe('Date (YYYY-MM-DD or "today")'),
    hours: z.number().optional().describe('Hours to log. Omit to start a running timer.'),
    notes: z.string().optional().describe('Notes/description'),
    startedTime: z
      .string()
      .optional()
      .describe('Start time (e.g. "8:00am"). Use instead of hours for time-based tracking.'),
    endedTime: z
      .string()
      .optional()
      .describe('End time (e.g. "5:00pm"). Omit to start a running timer.'),
    userId: z.number().optional().describe('User ID (defaults to authenticated user)'),
  },
  async (params) => {
    const body: Record<string, unknown> = {
      project_id: params.projectId,
      task_id: params.taskId,
      spent_date: params.spentDate === 'today' ? today() : params.spentDate,
    };
    if (params.hours !== undefined) body['hours'] = params.hours;
    if (params.notes) body['notes'] = params.notes;
    if (params.startedTime) body['started_time'] = params.startedTime;
    if (params.endedTime) body['ended_time'] = params.endedTime;
    if (params.userId) body['user_id'] = params.userId;

    const resp = await harvestFetch('/time_entries', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const e = (await assertOk(resp, 'Create time entry')) as {
      id: number;
      spent_date: string;
      hours: number;
      is_running: boolean;
      project: { name: string };
      task: { name: string };
    };
    const running = e.is_running ? ' (timer running)' : '';
    return textResult(
      `Time entry created!\n- **${e.project.name} > ${e.task.name}**\n- Date: ${e.spent_date}\n- Hours: ${e.hours}h${running}\n- ID: ${e.id}`,
    );
  },
);

server.tool(
  'update-time-entry',
  'Update an existing time entry (change hours, notes, date, project, or task).',
  {
    timeEntryId: z.number().describe('Time entry ID'),
    projectId: z.number().optional().describe('New project ID'),
    taskId: z.number().optional().describe('New task ID'),
    spentDate: z.string().optional().describe('New date (YYYY-MM-DD)'),
    hours: z.number().optional().describe('New hours'),
    notes: z.string().optional().describe('New notes'),
    startedTime: z.string().optional().describe('New start time'),
    endedTime: z.string().optional().describe('New end time'),
  },
  async (params) => {
    const body: Record<string, unknown> = {};
    if (params.projectId) body['project_id'] = params.projectId;
    if (params.taskId) body['task_id'] = params.taskId;
    if (params.spentDate) body['spent_date'] = params.spentDate;
    if (params.hours !== undefined) body['hours'] = params.hours;
    if (params.notes !== undefined) body['notes'] = params.notes;
    if (params.startedTime) body['started_time'] = params.startedTime;
    if (params.endedTime) body['ended_time'] = params.endedTime;

    const resp = await harvestFetch(`/time_entries/${params.timeEntryId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    const e = (await assertOk(resp, 'Update time entry')) as {
      id: number;
      spent_date: string;
      hours: number;
      project: { name: string };
      task: { name: string };
    };
    return textResult(
      `Time entry updated!\n- **${e.project.name} > ${e.task.name}**\n- Date: ${e.spent_date}\n- Hours: ${e.hours}h\n- ID: ${e.id}`,
    );
  },
);

server.tool(
  'delete-time-entry',
  'Delete a time entry by ID.',
  {
    timeEntryId: z.number().describe('Time entry ID'),
  },
  async ({ timeEntryId }) => {
    const resp = await harvestFetch(`/time_entries/${timeEntryId}`, {
      method: 'DELETE',
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`Delete failed (${resp.status}): ${body}`);
    }
    return textResult(`Time entry ${timeEntryId} deleted.`);
  },
);

server.tool(
  'start-timer',
  'Start a timer for a project/task. Creates a new running time entry.',
  {
    projectId: z.number().describe('Project ID'),
    taskId: z.number().describe('Task ID'),
    notes: z.string().optional().describe('Notes/description'),
  },
  async (params) => {
    const body: Record<string, unknown> = {
      project_id: params.projectId,
      task_id: params.taskId,
      spent_date: today(),
    };
    if (params.notes) body['notes'] = params.notes;

    const resp = await harvestFetch('/time_entries', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const e = (await assertOk(resp, 'Start timer')) as {
      id: number;
      project: { name: string };
      task: { name: string };
    };
    return textResult(
      `Timer started!\n- **${e.project.name} > ${e.task.name}**\n- ID: ${e.id}`,
    );
  },
);

server.tool(
  'stop-timer',
  'Stop a running time entry timer.',
  {
    timeEntryId: z.number().describe('Time entry ID of the running timer'),
  },
  async ({ timeEntryId }) => {
    const resp = await harvestFetch(`/time_entries/${timeEntryId}/stop`, {
      method: 'PATCH',
    });
    const e = (await assertOk(resp, 'Stop timer')) as {
      id: number;
      hours: number;
      project: { name: string };
      task: { name: string };
    };
    return textResult(
      `Timer stopped!\n- **${e.project.name} > ${e.task.name}**\n- Hours: ${e.hours}h\n- ID: ${e.id}`,
    );
  },
);

server.tool(
  'restart-timer',
  'Restart a previously stopped time entry timer.',
  {
    timeEntryId: z.number().describe('Time entry ID to restart'),
  },
  async ({ timeEntryId }) => {
    const resp = await harvestFetch(`/time_entries/${timeEntryId}/restart`, {
      method: 'PATCH',
    });
    const e = (await assertOk(resp, 'Restart timer')) as {
      id: number;
      project: { name: string };
      task: { name: string };
    };
    return textResult(
      `Timer restarted!\n- **${e.project.name} > ${e.task.name}**\n- ID: ${e.id}`,
    );
  },
);

// ── Projects ───────────────────────────────────────────────

server.tool(
  'list-projects',
  'List all projects, optionally filtered by client or active status.',
  {
    isActive: z.boolean().optional().describe('Filter by active status'),
    clientId: z.number().optional().describe('Filter by client ID'),
    perPage: z.number().min(1).max(2000).default(100).describe('Results per page'),
  },
  async (params) => {
    const qp: Record<string, string> = {};
    if (params.isActive !== undefined) qp['is_active'] = String(params.isActive);
    if (params.clientId) qp['client_id'] = String(params.clientId);
    qp['per_page'] = String(params.perPage);

    const resp = await harvestFetch('/projects', { params: qp });
    const data = (await assertOk(resp, 'List projects')) as {
      projects: Array<{
        id: number;
        name: string;
        code: string;
        is_active: boolean;
        client: { id: number; name: string };
        budget: number | null;
        budget_by: string;
      }>;
      total_entries: number;
    };

    if (data.projects.length === 0) return textResult('No projects found.');

    const lines = data.projects.map((p) => {
      const budget = p.budget ? ` | Budget: ${p.budget}h` : '';
      const code = p.code ? ` (${p.code})` : '';
      const active = p.is_active ? '' : ' [INACTIVE]';
      return `- **${p.name}**${code} — ${p.client.name}${budget}${active} (id: ${p.id})`;
    });
    lines.push(`\n_Total: ${data.total_entries} projects_`);
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'get-project',
  'Retrieve a single project by ID with full details.',
  {
    projectId: z.number().describe('Project ID'),
  },
  async ({ projectId }) => {
    const resp = await harvestFetch(`/projects/${projectId}`);
    const p = (await assertOk(resp, 'Get project')) as {
      id: number;
      name: string;
      code: string;
      is_active: boolean;
      is_billable: boolean;
      client: { id: number; name: string };
      budget: number | null;
      budget_by: string;
      hourly_rate: number | null;
      notes: string | null;
      starts_on: string | null;
      ends_on: string | null;
    };
    const notes = p.notes ? `\nNotes: ${p.notes}` : '';
    const dates =
      p.starts_on || p.ends_on ? `\nDates: ${p.starts_on ?? '?'} → ${p.ends_on ?? '?'}` : '';
    return textResult(
      `**${p.name}** (${p.code || 'no code'})\nClient: ${p.client.name}\nActive: ${p.is_active} | Billable: ${p.is_billable}\nBudget: ${p.budget ?? 'none'} (${p.budget_by})\nHourly rate: ${p.hourly_rate ?? 'none'}${dates}${notes}\nID: ${p.id}`,
    );
  },
);

// ── Tasks ──────────────────────────────────────────────────

server.tool(
  'list-tasks',
  'List all tasks in the Harvest account.',
  {
    isActive: z.boolean().optional().describe('Filter by active status'),
    perPage: z.number().min(1).max(2000).default(100).describe('Results per page'),
  },
  async (params) => {
    const qp: Record<string, string> = {};
    if (params.isActive !== undefined) qp['is_active'] = String(params.isActive);
    qp['per_page'] = String(params.perPage);

    const resp = await harvestFetch('/tasks', { params: qp });
    const data = (await assertOk(resp, 'List tasks')) as {
      tasks: Array<{
        id: number;
        name: string;
        is_active: boolean;
        billable_by_default: boolean;
        default_hourly_rate: number;
      }>;
      total_entries: number;
    };

    if (data.tasks.length === 0) return textResult('No tasks found.');

    const lines = data.tasks.map((t) => {
      const active = t.is_active ? '' : ' [INACTIVE]';
      const billable = t.billable_by_default ? 'billable' : 'non-billable';
      return `- **${t.name}** — ${billable}, ${t.default_hourly_rate}/h${active} (id: ${t.id})`;
    });
    lines.push(`\n_Total: ${data.total_entries} tasks_`);
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'list-project-task-assignments',
  'List task assignments for a project (which tasks can be logged against a project).',
  {
    projectId: z.number().describe('Project ID'),
    isActive: z.boolean().optional().describe('Filter by active status'),
  },
  async (params) => {
    const qp: Record<string, string> = {};
    if (params.isActive !== undefined) qp['is_active'] = String(params.isActive);

    const resp = await harvestFetch(
      `/projects/${params.projectId}/task_assignments`,
      { params: qp },
    );
    const data = (await assertOk(resp, 'List task assignments')) as {
      task_assignments: Array<{
        id: number;
        task: { id: number; name: string };
        billable: boolean;
        hourly_rate: number | null;
        budget: number | null;
        is_active: boolean;
      }>;
      total_entries: number;
    };

    if (data.task_assignments.length === 0) return textResult('No task assignments found.');

    const lines = data.task_assignments.map((ta) => {
      const billable = ta.billable ? 'billable' : 'non-billable';
      const rate = ta.hourly_rate ? `, ${ta.hourly_rate}/h` : '';
      const budget = ta.budget ? `, budget: ${ta.budget}h` : '';
      return `- **${ta.task.name}** — ${billable}${rate}${budget} (task_id: ${ta.task.id})`;
    });
    lines.push(`\n_Total: ${data.total_entries} assignments_`);
    return textResult(lines.join('\n'));
  },
);

// ── Users ──────────────────────────────────────────────────

server.tool(
  'get-me',
  'Get the currently authenticated user profile.',
  {},
  async () => {
    const resp = await harvestFetch('/users/me');
    const u = (await assertOk(resp, 'Get me')) as {
      id: number;
      first_name: string;
      last_name: string;
      email: string;
      timezone: string;
      weekly_capacity: number;
      is_active: boolean;
      roles: string[];
    };
    const capacity = (u.weekly_capacity / 3600).toFixed(0);
    return textResult(
      `**${u.first_name} ${u.last_name}**\nEmail: ${u.email}\nTimezone: ${u.timezone}\nWeekly capacity: ${capacity}h\nRoles: ${u.roles.join(', ') || 'none'}\nID: ${u.id}`,
    );
  },
);

server.tool(
  'list-users',
  'List all users in the Harvest account.',
  {
    isActive: z.boolean().optional().describe('Filter by active status'),
    perPage: z.number().min(1).max(2000).default(100).describe('Results per page'),
  },
  async (params) => {
    const qp: Record<string, string> = {};
    if (params.isActive !== undefined) qp['is_active'] = String(params.isActive);
    qp['per_page'] = String(params.perPage);

    const resp = await harvestFetch('/users', { params: qp });
    const data = (await assertOk(resp, 'List users')) as {
      users: Array<{
        id: number;
        first_name: string;
        last_name: string;
        email: string;
        is_active: boolean;
        roles: string[];
      }>;
      total_entries: number;
    };

    if (data.users.length === 0) return textResult('No users found.');

    const lines = data.users.map((u) => {
      const active = u.is_active ? '' : ' [INACTIVE]';
      return `- **${u.first_name} ${u.last_name}** — ${u.email}${active} (id: ${u.id})`;
    });
    lines.push(`\n_Total: ${data.total_entries} users_`);
    return textResult(lines.join('\n'));
  },
);

// ── Clients ────────────────────────────────────────────────

server.tool(
  'list-clients',
  'List all clients in the Harvest account.',
  {
    isActive: z.boolean().optional().describe('Filter by active status'),
    perPage: z.number().min(1).max(2000).default(100).describe('Results per page'),
  },
  async (params) => {
    const qp: Record<string, string> = {};
    if (params.isActive !== undefined) qp['is_active'] = String(params.isActive);
    qp['per_page'] = String(params.perPage);

    const resp = await harvestFetch('/clients', { params: qp });
    const data = (await assertOk(resp, 'List clients')) as {
      clients: Array<{
        id: number;
        name: string;
        is_active: boolean;
        currency: string;
      }>;
      total_entries: number;
    };

    if (data.clients.length === 0) return textResult('No clients found.');

    const lines = data.clients.map((c) => {
      const active = c.is_active ? '' : ' [INACTIVE]';
      return `- **${c.name}** — ${c.currency}${active} (id: ${c.id})`;
    });
    lines.push(`\n_Total: ${data.total_entries} clients_`);
    return textResult(lines.join('\n'));
  },
);

// ── Projects CRUD ──────────────────────────────────────────

server.tool(
  'create-project',
  'Create a new project.',
  {
    clientId: z.number().describe('Client ID'),
    name: z.string().describe('Project name'),
    isBillable: z.boolean().describe('Whether the project is billable'),
    billBy: z.enum(['Project', 'Tasks', 'People', 'none']).describe('Billing method'),
    budgetBy: z
      .enum(['project', 'project_cost', 'task', 'task_fees', 'person', 'none'])
      .describe('Budget method'),
    code: z.string().optional().describe('Project code'),
    isActive: z.boolean().optional().describe('Active status (default: true)'),
    isFixedFee: z.boolean().optional().describe('Fixed fee project'),
    hourlyRate: z.number().optional().describe('Hourly rate'),
    budget: z.number().optional().describe('Budget in hours'),
    budgetIsMonthly: z.boolean().optional().describe('Monthly budget (default: false)'),
    costBudget: z.number().optional().describe('Monetary budget'),
    fee: z.number().optional().describe('Fixed fee amount'),
    notes: z.string().optional().describe('Project notes'),
    startsOn: z.string().optional().describe('Start date (YYYY-MM-DD)'),
    endsOn: z.string().optional().describe('End date (YYYY-MM-DD)'),
    notifyWhenOverBudget: z.boolean().optional().describe('Notify when over budget'),
    overBudgetNotificationPercentage: z.number().optional().describe('Budget notification threshold %'),
    showBudgetToAll: z.boolean().optional().describe('Show budget to all users'),
  },
  async (params) => {
    const body: Record<string, unknown> = {
      client_id: params.clientId,
      name: params.name,
      is_billable: params.isBillable,
      bill_by: params.billBy,
      budget_by: params.budgetBy,
    };
    if (params.code) body['code'] = params.code;
    if (params.isActive !== undefined) body['is_active'] = params.isActive;
    if (params.isFixedFee !== undefined) body['is_fixed_fee'] = params.isFixedFee;
    if (params.hourlyRate !== undefined) body['hourly_rate'] = params.hourlyRate;
    if (params.budget !== undefined) body['budget'] = params.budget;
    if (params.budgetIsMonthly !== undefined) body['budget_is_monthly'] = params.budgetIsMonthly;
    if (params.costBudget !== undefined) body['cost_budget'] = params.costBudget;
    if (params.fee !== undefined) body['fee'] = params.fee;
    if (params.notes) body['notes'] = params.notes;
    if (params.startsOn) body['starts_on'] = params.startsOn;
    if (params.endsOn) body['ends_on'] = params.endsOn;
    if (params.notifyWhenOverBudget !== undefined)
      body['notify_when_over_budget'] = params.notifyWhenOverBudget;
    if (params.overBudgetNotificationPercentage !== undefined)
      body['over_budget_notification_percentage'] = params.overBudgetNotificationPercentage;
    if (params.showBudgetToAll !== undefined) body['show_budget_to_all'] = params.showBudgetToAll;

    const resp = await harvestFetch('/projects', { method: 'POST', body: JSON.stringify(body) });
    const p = (await assertOk(resp, 'Create project')) as { id: number; name: string; client: { name: string } };
    return textResult(`Project created!\n- **${p.name}** — ${p.client.name}\n- ID: ${p.id}`);
  },
);

server.tool(
  'update-project',
  'Update an existing project.',
  {
    projectId: z.number().describe('Project ID'),
    name: z.string().optional().describe('New name'),
    clientId: z.number().optional().describe('New client ID'),
    isBillable: z.boolean().optional().describe('Billable status'),
    billBy: z.enum(['Project', 'Tasks', 'People', 'none']).optional().describe('Billing method'),
    budgetBy: z.enum(['project', 'project_cost', 'task', 'task_fees', 'person', 'none']).optional().describe('Budget method'),
    code: z.string().optional().describe('Project code'),
    isActive: z.boolean().optional().describe('Active status'),
    hourlyRate: z.number().optional().describe('Hourly rate'),
    budget: z.number().optional().describe('Budget in hours'),
    fee: z.number().optional().describe('Fixed fee amount'),
    notes: z.string().optional().describe('Project notes'),
    startsOn: z.string().optional().describe('Start date (YYYY-MM-DD)'),
    endsOn: z.string().optional().describe('End date (YYYY-MM-DD)'),
  },
  async (params) => {
    const body: Record<string, unknown> = {};
    if (params.name) body['name'] = params.name;
    if (params.clientId) body['client_id'] = params.clientId;
    if (params.isBillable !== undefined) body['is_billable'] = params.isBillable;
    if (params.billBy) body['bill_by'] = params.billBy;
    if (params.budgetBy) body['budget_by'] = params.budgetBy;
    if (params.code) body['code'] = params.code;
    if (params.isActive !== undefined) body['is_active'] = params.isActive;
    if (params.hourlyRate !== undefined) body['hourly_rate'] = params.hourlyRate;
    if (params.budget !== undefined) body['budget'] = params.budget;
    if (params.fee !== undefined) body['fee'] = params.fee;
    if (params.notes !== undefined) body['notes'] = params.notes;
    if (params.startsOn) body['starts_on'] = params.startsOn;
    if (params.endsOn) body['ends_on'] = params.endsOn;

    const resp = await harvestFetch(`/projects/${params.projectId}`, { method: 'PATCH', body: JSON.stringify(body) });
    const p = (await assertOk(resp, 'Update project')) as { id: number; name: string };
    return textResult(`Project updated: **${p.name}** (id: ${p.id})`);
  },
);

server.tool(
  'delete-project',
  'Delete a project by ID.',
  { projectId: z.number().describe('Project ID') },
  async ({ projectId }) => {
    const resp = await harvestFetch(`/projects/${projectId}`, { method: 'DELETE' });
    if (!resp.ok) { const b = await resp.text(); throw new Error(`Delete failed (${resp.status}): ${b}`); }
    return textResult(`Project ${projectId} deleted.`);
  },
);

// ── Task Assignments CRUD ──────────────────────────────────

server.tool(
  'create-task-assignment',
  'Assign a task to a project.',
  {
    projectId: z.number().describe('Project ID'),
    taskId: z.number().describe('Task ID to assign'),
    isActive: z.boolean().optional().describe('Active status'),
    billable: z.boolean().optional().describe('Billable'),
    hourlyRate: z.number().optional().describe('Hourly rate'),
    budget: z.number().optional().describe('Budget in hours'),
  },
  async (params) => {
    const body: Record<string, unknown> = { task_id: params.taskId };
    if (params.isActive !== undefined) body['is_active'] = params.isActive;
    if (params.billable !== undefined) body['billable'] = params.billable;
    if (params.hourlyRate !== undefined) body['hourly_rate'] = params.hourlyRate;
    if (params.budget !== undefined) body['budget'] = params.budget;

    const resp = await harvestFetch(`/projects/${params.projectId}/task_assignments`, { method: 'POST', body: JSON.stringify(body) });
    const ta = (await assertOk(resp, 'Create task assignment')) as { id: number; task: { name: string } };
    return textResult(`Task assigned: **${ta.task.name}** (assignment id: ${ta.id})`);
  },
);

server.tool(
  'update-task-assignment',
  'Update a task assignment on a project.',
  {
    projectId: z.number().describe('Project ID'),
    taskAssignmentId: z.number().describe('Task assignment ID'),
    isActive: z.boolean().optional().describe('Active status'),
    billable: z.boolean().optional().describe('Billable'),
    hourlyRate: z.number().optional().describe('Hourly rate'),
    budget: z.number().optional().describe('Budget in hours'),
  },
  async (params) => {
    const body: Record<string, unknown> = {};
    if (params.isActive !== undefined) body['is_active'] = params.isActive;
    if (params.billable !== undefined) body['billable'] = params.billable;
    if (params.hourlyRate !== undefined) body['hourly_rate'] = params.hourlyRate;
    if (params.budget !== undefined) body['budget'] = params.budget;

    const resp = await harvestFetch(`/projects/${params.projectId}/task_assignments/${params.taskAssignmentId}`, { method: 'PATCH', body: JSON.stringify(body) });
    const ta = (await assertOk(resp, 'Update task assignment')) as { id: number; task: { name: string } };
    return textResult(`Task assignment updated: **${ta.task.name}** (id: ${ta.id})`);
  },
);

server.tool(
  'delete-task-assignment',
  'Remove a task assignment from a project.',
  {
    projectId: z.number().describe('Project ID'),
    taskAssignmentId: z.number().describe('Task assignment ID'),
  },
  async ({ projectId, taskAssignmentId }) => {
    const resp = await harvestFetch(`/projects/${projectId}/task_assignments/${taskAssignmentId}`, { method: 'DELETE' });
    if (!resp.ok) { const b = await resp.text(); throw new Error(`Delete failed (${resp.status}): ${b}`); }
    return textResult(`Task assignment ${taskAssignmentId} deleted.`);
  },
);

// ── User Assignments CRUD ──────────────────────────────────

server.tool(
  'list-project-user-assignments',
  'List user assignments for a project (which users are assigned).',
  {
    projectId: z.number().describe('Project ID'),
    isActive: z.boolean().optional().describe('Filter by active status'),
  },
  async (params) => {
    const qp: Record<string, string> = {};
    if (params.isActive !== undefined) qp['is_active'] = String(params.isActive);

    const resp = await harvestFetch(`/projects/${params.projectId}/user_assignments`, { params: qp });
    const data = (await assertOk(resp, 'List user assignments')) as {
      user_assignments: Array<{
        id: number;
        user: { id: number; name: string };
        is_active: boolean;
        is_project_manager: boolean;
        hourly_rate: number | null;
        budget: number | null;
      }>;
      total_entries: number;
    };

    if (data.user_assignments.length === 0) return textResult('No user assignments found.');

    const lines = data.user_assignments.map((ua) => {
      const pm = ua.is_project_manager ? ' [PM]' : '';
      const rate = ua.hourly_rate ? `, ${ua.hourly_rate}/h` : '';
      return `- **${ua.user.name}**${pm}${rate} (user_id: ${ua.user.id}, assignment_id: ${ua.id})`;
    });
    lines.push(`\n_Total: ${data.total_entries} assignments_`);
    return textResult(lines.join('\n'));
  },
);

server.tool(
  'create-user-assignment',
  'Assign a user to a project.',
  {
    projectId: z.number().describe('Project ID'),
    userId: z.number().describe('User ID to assign'),
    isActive: z.boolean().optional().describe('Active status'),
    isProjectManager: z.boolean().optional().describe('Project manager role'),
    useDefaultRates: z.boolean().optional().describe('Use default rates'),
    hourlyRate: z.number().optional().describe('Hourly rate'),
    budget: z.number().optional().describe('Budget in hours'),
  },
  async (params) => {
    const body: Record<string, unknown> = { user_id: params.userId };
    if (params.isActive !== undefined) body['is_active'] = params.isActive;
    if (params.isProjectManager !== undefined) body['is_project_manager'] = params.isProjectManager;
    if (params.useDefaultRates !== undefined) body['use_default_rates'] = params.useDefaultRates;
    if (params.hourlyRate !== undefined) body['hourly_rate'] = params.hourlyRate;
    if (params.budget !== undefined) body['budget'] = params.budget;

    const resp = await harvestFetch(`/projects/${params.projectId}/user_assignments`, { method: 'POST', body: JSON.stringify(body) });
    const ua = (await assertOk(resp, 'Create user assignment')) as { id: number; user: { name: string } };
    return textResult(`User assigned: **${ua.user.name}** (assignment id: ${ua.id})`);
  },
);

server.tool(
  'update-user-assignment',
  'Update a user assignment on a project.',
  {
    projectId: z.number().describe('Project ID'),
    userAssignmentId: z.number().describe('User assignment ID'),
    isActive: z.boolean().optional().describe('Active status'),
    isProjectManager: z.boolean().optional().describe('Project manager role'),
    useDefaultRates: z.boolean().optional().describe('Use default rates'),
    hourlyRate: z.number().optional().describe('Hourly rate'),
    budget: z.number().optional().describe('Budget in hours'),
  },
  async (params) => {
    const body: Record<string, unknown> = {};
    if (params.isActive !== undefined) body['is_active'] = params.isActive;
    if (params.isProjectManager !== undefined) body['is_project_manager'] = params.isProjectManager;
    if (params.useDefaultRates !== undefined) body['use_default_rates'] = params.useDefaultRates;
    if (params.hourlyRate !== undefined) body['hourly_rate'] = params.hourlyRate;
    if (params.budget !== undefined) body['budget'] = params.budget;

    const resp = await harvestFetch(`/projects/${params.projectId}/user_assignments/${params.userAssignmentId}`, { method: 'PATCH', body: JSON.stringify(body) });
    const ua = (await assertOk(resp, 'Update user assignment')) as { id: number; user: { name: string } };
    return textResult(`User assignment updated: **${ua.user.name}** (id: ${ua.id})`);
  },
);

server.tool(
  'delete-user-assignment',
  'Remove a user assignment from a project.',
  {
    projectId: z.number().describe('Project ID'),
    userAssignmentId: z.number().describe('User assignment ID'),
  },
  async ({ projectId, userAssignmentId }) => {
    const resp = await harvestFetch(`/projects/${projectId}/user_assignments/${userAssignmentId}`, { method: 'DELETE' });
    if (!resp.ok) { const b = await resp.text(); throw new Error(`Delete failed (${resp.status}): ${b}`); }
    return textResult(`User assignment ${userAssignmentId} deleted.`);
  },
);

// ── Tasks CRUD ─────────────────────────────────────────────

server.tool(
  'create-task',
  'Create a new task in the Harvest account.',
  {
    name: z.string().describe('Task name'),
    billableByDefault: z.boolean().optional().describe('Billable by default (default: true)'),
    defaultHourlyRate: z.number().optional().describe('Default hourly rate'),
    isDefault: z.boolean().optional().describe('Auto-add to new projects'),
    isActive: z.boolean().optional().describe('Active status'),
  },
  async (params) => {
    const body: Record<string, unknown> = { name: params.name };
    if (params.billableByDefault !== undefined) body['billable_by_default'] = params.billableByDefault;
    if (params.defaultHourlyRate !== undefined) body['default_hourly_rate'] = params.defaultHourlyRate;
    if (params.isDefault !== undefined) body['is_default'] = params.isDefault;
    if (params.isActive !== undefined) body['is_active'] = params.isActive;

    const resp = await harvestFetch('/tasks', { method: 'POST', body: JSON.stringify(body) });
    const t = (await assertOk(resp, 'Create task')) as { id: number; name: string };
    return textResult(`Task created: **${t.name}** (id: ${t.id})`);
  },
);

server.tool(
  'update-task',
  'Update an existing task.',
  {
    taskId: z.number().describe('Task ID'),
    name: z.string().optional().describe('New name'),
    billableByDefault: z.boolean().optional().describe('Billable by default'),
    defaultHourlyRate: z.number().optional().describe('Default hourly rate'),
    isDefault: z.boolean().optional().describe('Auto-add to new projects'),
    isActive: z.boolean().optional().describe('Active status'),
  },
  async (params) => {
    const body: Record<string, unknown> = {};
    if (params.name) body['name'] = params.name;
    if (params.billableByDefault !== undefined) body['billable_by_default'] = params.billableByDefault;
    if (params.defaultHourlyRate !== undefined) body['default_hourly_rate'] = params.defaultHourlyRate;
    if (params.isDefault !== undefined) body['is_default'] = params.isDefault;
    if (params.isActive !== undefined) body['is_active'] = params.isActive;

    const resp = await harvestFetch(`/tasks/${params.taskId}`, { method: 'PATCH', body: JSON.stringify(body) });
    const t = (await assertOk(resp, 'Update task')) as { id: number; name: string };
    return textResult(`Task updated: **${t.name}** (id: ${t.id})`);
  },
);

server.tool(
  'delete-task',
  'Delete a task by ID.',
  { taskId: z.number().describe('Task ID') },
  async ({ taskId }) => {
    const resp = await harvestFetch(`/tasks/${taskId}`, { method: 'DELETE' });
    if (!resp.ok) { const b = await resp.text(); throw new Error(`Delete failed (${resp.status}): ${b}`); }
    return textResult(`Task ${taskId} deleted.`);
  },
);

// ── Clients CRUD ───────────────────────────────────────────

server.tool(
  'get-client',
  'Retrieve a single client by ID.',
  { clientId: z.number().describe('Client ID') },
  async ({ clientId }) => {
    const resp = await harvestFetch(`/clients/${clientId}`);
    const c = (await assertOk(resp, 'Get client')) as {
      id: number; name: string; is_active: boolean; address: string | null; currency: string;
    };
    const address = c.address ? `\nAddress: ${c.address}` : '';
    return textResult(`**${c.name}**\nCurrency: ${c.currency}\nActive: ${c.is_active}${address}\nID: ${c.id}`);
  },
);

server.tool(
  'create-client',
  'Create a new client.',
  {
    name: z.string().describe('Client name'),
    isActive: z.boolean().optional().describe('Active status'),
    address: z.string().optional().describe('Client address'),
    currency: z.string().optional().describe('Currency code (e.g. EUR, USD)'),
  },
  async (params) => {
    const body: Record<string, unknown> = { name: params.name };
    if (params.isActive !== undefined) body['is_active'] = params.isActive;
    if (params.address) body['address'] = params.address;
    if (params.currency) body['currency'] = params.currency;

    const resp = await harvestFetch('/clients', { method: 'POST', body: JSON.stringify(body) });
    const c = (await assertOk(resp, 'Create client')) as { id: number; name: string };
    return textResult(`Client created: **${c.name}** (id: ${c.id})`);
  },
);

server.tool(
  'update-client',
  'Update an existing client.',
  {
    clientId: z.number().describe('Client ID'),
    name: z.string().optional().describe('New name'),
    isActive: z.boolean().optional().describe('Active status'),
    address: z.string().optional().describe('Address'),
    currency: z.string().optional().describe('Currency code'),
  },
  async (params) => {
    const body: Record<string, unknown> = {};
    if (params.name) body['name'] = params.name;
    if (params.isActive !== undefined) body['is_active'] = params.isActive;
    if (params.address !== undefined) body['address'] = params.address;
    if (params.currency) body['currency'] = params.currency;

    const resp = await harvestFetch(`/clients/${params.clientId}`, { method: 'PATCH', body: JSON.stringify(body) });
    const c = (await assertOk(resp, 'Update client')) as { id: number; name: string };
    return textResult(`Client updated: **${c.name}** (id: ${c.id})`);
  },
);

server.tool(
  'delete-client',
  'Delete a client by ID.',
  { clientId: z.number().describe('Client ID') },
  async ({ clientId }) => {
    const resp = await harvestFetch(`/clients/${clientId}`, { method: 'DELETE' });
    if (!resp.ok) { const b = await resp.text(); throw new Error(`Delete failed (${resp.status}): ${b}`); }
    return textResult(`Client ${clientId} deleted.`);
  },
);

// ── Users CRUD ─────────────────────────────────────────────

server.tool(
  'get-user',
  'Retrieve a single user by ID.',
  { userId: z.number().describe('User ID') },
  async ({ userId }) => {
    const resp = await harvestFetch(`/users/${userId}`);
    const u = (await assertOk(resp, 'Get user')) as {
      id: number; first_name: string; last_name: string; email: string;
      timezone: string; is_active: boolean; is_contractor: boolean;
      weekly_capacity: number; roles: string[]; access_roles: string[];
    };
    const capacity = (u.weekly_capacity / 3600).toFixed(0);
    return textResult(
      `**${u.first_name} ${u.last_name}**\nEmail: ${u.email}\nTimezone: ${u.timezone}\nCapacity: ${capacity}h/week\nContractor: ${u.is_contractor}\nRoles: ${u.roles.join(', ') || 'none'}\nAccess: ${u.access_roles.join(', ') || 'member'}\nActive: ${u.is_active}\nID: ${u.id}`,
    );
  },
);

server.tool(
  'create-user',
  'Create a new user in the Harvest account.',
  {
    firstName: z.string().describe('First name'),
    lastName: z.string().describe('Last name'),
    email: z.string().describe('Email address'),
    timezone: z.string().optional().describe('Timezone'),
    isContractor: z.boolean().optional().describe('Contractor status'),
    isActive: z.boolean().optional().describe('Active status'),
    weeklyCapacity: z.number().optional().describe('Weekly capacity in seconds'),
    defaultHourlyRate: z.number().optional().describe('Default hourly rate'),
    costRate: z.number().optional().describe('Cost rate'),
    roles: z.array(z.string()).optional().describe('Roles'),
    accessRoles: z.array(z.string()).optional().describe('Access roles (administrator, manager, member)'),
    hasAccessToAllFutureProjects: z.boolean().optional().describe('Access to all future projects'),
  },
  async (params) => {
    const body: Record<string, unknown> = {
      first_name: params.firstName,
      last_name: params.lastName,
      email: params.email,
    };
    if (params.timezone) body['timezone'] = params.timezone;
    if (params.isContractor !== undefined) body['is_contractor'] = params.isContractor;
    if (params.isActive !== undefined) body['is_active'] = params.isActive;
    if (params.weeklyCapacity !== undefined) body['weekly_capacity'] = params.weeklyCapacity;
    if (params.defaultHourlyRate !== undefined) body['default_hourly_rate'] = params.defaultHourlyRate;
    if (params.costRate !== undefined) body['cost_rate'] = params.costRate;
    if (params.roles) body['roles'] = params.roles;
    if (params.accessRoles) body['access_roles'] = params.accessRoles;
    if (params.hasAccessToAllFutureProjects !== undefined)
      body['has_access_to_all_future_projects'] = params.hasAccessToAllFutureProjects;

    const resp = await harvestFetch('/users', { method: 'POST', body: JSON.stringify(body) });
    const u = (await assertOk(resp, 'Create user')) as { id: number; first_name: string; last_name: string };
    return textResult(`User created: **${u.first_name} ${u.last_name}** (id: ${u.id})`);
  },
);

server.tool(
  'update-user',
  'Update an existing user.',
  {
    userId: z.number().describe('User ID'),
    firstName: z.string().optional().describe('First name'),
    lastName: z.string().optional().describe('Last name'),
    email: z.string().optional().describe('Email address'),
    timezone: z.string().optional().describe('Timezone'),
    isContractor: z.boolean().optional().describe('Contractor status'),
    isActive: z.boolean().optional().describe('Active status (false to archive)'),
    weeklyCapacity: z.number().optional().describe('Weekly capacity in seconds'),
    roles: z.array(z.string()).optional().describe('Roles'),
    accessRoles: z.array(z.string()).optional().describe('Access roles'),
  },
  async (params) => {
    const body: Record<string, unknown> = {};
    if (params.firstName) body['first_name'] = params.firstName;
    if (params.lastName) body['last_name'] = params.lastName;
    if (params.email) body['email'] = params.email;
    if (params.timezone) body['timezone'] = params.timezone;
    if (params.isContractor !== undefined) body['is_contractor'] = params.isContractor;
    if (params.isActive !== undefined) body['is_active'] = params.isActive;
    if (params.weeklyCapacity !== undefined) body['weekly_capacity'] = params.weeklyCapacity;
    if (params.roles) body['roles'] = params.roles;
    if (params.accessRoles) body['access_roles'] = params.accessRoles;

    const resp = await harvestFetch(`/users/${params.userId}`, { method: 'PATCH', body: JSON.stringify(body) });
    const u = (await assertOk(resp, 'Update user')) as { id: number; first_name: string; last_name: string };
    return textResult(`User updated: **${u.first_name} ${u.last_name}** (id: ${u.id})`);
  },
);

server.tool(
  'delete-user',
  'Delete a user by ID (only if no time entries or expenses).',
  { userId: z.number().describe('User ID') },
  async ({ userId }) => {
    const resp = await harvestFetch(`/users/${userId}`, { method: 'DELETE' });
    if (!resp.ok) { const b = await resp.text(); throw new Error(`Delete failed (${resp.status}): ${b}`); }
    return textResult(`User ${userId} deleted.`);
  },
);

// ── Company ────────────────────────────────────────────────

server.tool(
  'get-company',
  'Get company information and settings.',
  {},
  async () => {
    const resp = await harvestFetch('/company');
    const c = (await assertOk(resp, 'Get company')) as {
      name: string;
      full_domain: string;
      is_active: boolean;
      week_start_day: string;
      time_format: string;
      plan_type: string;
      clock: string;
      currency_code_display: string;
      weekly_capacity: number;
    };
    const capacity = (c.weekly_capacity / 3600).toFixed(0);
    return textResult(
      `**${c.name}**\nDomain: ${c.full_domain}\nPlan: ${c.plan_type}\nWeek starts: ${c.week_start_day}\nTime format: ${c.time_format} (${c.clock})\nCurrency: ${c.currency_code_display}\nWeekly capacity: ${capacity}h`,
    );
  },
);

// ── Start ──────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
