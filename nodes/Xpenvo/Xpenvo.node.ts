import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

/**
 * Xpenvo Agents for n8n.
 *
 * Model calls get their hard limit through the OpenAI or Anthropic credential (base URL set to
 * Xpenvo, header X-Xpenvo-Key). This node covers the rest of a workflow:
 *   - Get Status: what the Xpenvo key can still spend, before starting expensive work,
 *   - Charge / Hold / Settle / Release: check and record spending that is not a model call
 *     (search APIs, scraping, paid tools), against the same budgets, run and customer limits,
 *     approvals and kill switch.
 *
 * Privacy: sends only what you put in the fields. Run, step and customer ids must be your own ids,
 * never an email address or other personal data.
 */

const TAG = /^[A-Za-z0-9_.:-]{1,64}$/;
const ONCE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const LABEL = /^[A-Za-z0-9_.:/-]{1,64}$/;
const HOLD_ID = /^req_[0-9a-f]{24}$/;
const DEFAULT_BASE = 'https://agents.xpenvo.com';

// The same plain-language reasons as the Xpenvo SDK.
const REASONS: Record<string, string> = {
	over_budget: 'A budget would go over its limit.',
	request_limit: 'One request could cost more than the per-request limit.',
	customer_limit: 'This end customer reached their limit.',
	run_limit: 'This run reached its spending limit.',
	hourly_limit: 'This key reached its hourly limit.',
	billing_inactive: 'The organisation has no active plan.',
	kill_switch: 'The kill switch is on.',
	key_paused: 'This key is paused.',
	budget_paused: 'The budget is paused.',
	policy_provider: 'The budget does not allow this provider.',
	policy_model: 'The budget does not allow this model.',
	policy_time: 'The budget may not be used at this time.',
	customer_required: 'The budget needs an end customer id on every request.',
	rate_limit: 'Too many requests a minute. Retry shortly.',
	loop_detected: 'The key sent the same request again and again, so it was paused.',
	spend_spike: 'The key spent far faster than usual, so it was paused.',
	approval_required: 'A person must approve this request first.',
	approval_pending: 'Still waiting for approval.',
	approval_denied: 'A person denied this request.',
	approval_limit: 'Too many approvals are waiting.',
	duplicate_request: 'This once ID was already used, so this copy was stopped and not charged.',
	rate_limited: 'Too many requests with this key. Retry shortly.',
	invalid_xpenvo_key: 'The Xpenvo key is missing, wrong or switched off. Check it under Xpenvo keys at https://agents.xpenvo.com/app',
};

const LABEL_HEADERS: Array<[string, string]> = [
	['run', 'X-Xpenvo-Run'],
	['step', 'X-Xpenvo-Step'],
	['customer', 'X-Xpenvo-Customer'],
];

function header(headers: IDataObject | undefined, name: string): string | undefined {
	const value = headers?.[name] ?? headers?.[name.toLowerCase()];
	return typeof value === 'string' && value ? value : undefined;
}

export class Xpenvo implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Xpenvo Agents',
		name: 'xpenvo',
		icon: { light: 'file:xpenvo.svg', dark: 'file:xpenvo.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"]}}',
		description:
			'Hard spending limits for AI workflows: check what is left, and check and record tool spending',
		defaults: { name: 'Xpenvo Agents' },
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [{ name: 'xpenvoApi', required: true }],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				default: 'status',
				options: [
					{
						name: 'Charge Spend',
						value: 'charge',
						action: 'Check and charge a known cost',
						description: 'Check a tool cost against the budget and charge it in one step',
					},
					{
						name: 'Get Status',
						value: 'status',
						action: 'Get what the key can still spend',
						description: 'Free. Whether the key can spend, and how much is left on each budget.',
					},
					{
						name: 'Hold Spend',
						value: 'hold',
						action: 'Hold the most a tool call could cost',
						description: 'Reserve the most it could cost; settle or release it afterwards',
					},
					{
						name: 'Release Hold',
						value: 'release',
						action: 'Free a hold that was not used',
						description: 'The held spend did not happen: free all of it',
					},
					{
						name: 'Settle Hold',
						value: 'settle',
						action: 'Charge the real cost of a hold',
						description: 'Charge the real cost of a held spend and free the rest',
					},
				],
			},
			{
				displayName: 'Price',
				name: 'priceFrom',
				type: 'options',
				noDataExpression: true,
				default: 'own',
				options: [
					{
						name: 'From the Xpenvo Price List',
						value: 'list',
						description: 'Choose a common paid tool; Xpenvo knows what it costs',
					},
					{ name: 'My Own Price', value: 'own', description: 'Type what it costs' },
				],
				displayOptions: { show: { operation: ['charge', 'hold'] } },
			},
			{
				displayName: 'Tool Name or ID',
				name: 'tool',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getTools' },
				default: '',
				required: true,
				description:
					'The paid tool this workflow is about to use. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
				displayOptions: { show: { operation: ['charge', 'hold'], priceFrom: ['list'] } },
			},
			{
				displayName: 'Tool Settings',
				name: 'toolOptions',
				type: 'fixedCollection',
				typeOptions: { multipleValues: true },
				placeholder: 'Add Setting',
				default: {},
				description:
					'Only the settings that change the price, for example search_depth = advanced. The tool list shows which ones a tool has. Never the search text.',
				options: [
					{
						displayName: 'Setting',
						name: 'setting',
						values: [
							{
								displayName: 'Name',
								name: 'name',
								type: 'string',
								default: '',
								placeholder: 'search_depth',
							},
							{
								displayName: 'Value',
								name: 'value',
								type: 'string',
								default: '',
								placeholder: 'advanced',
							},
						],
					},
				],
				displayOptions: { show: { operation: ['charge', 'hold'], priceFrom: ['list'] } },
			},
			{
				displayName: 'Label',
				name: 'label',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'serpapi',
				description:
					'Your own name for the tool or service, shown in the decision log. Letters, digits and _ . : / - only. Never personal data.',
				displayOptions: { show: { operation: ['charge', 'hold'] }, hide: { priceFrom: ['list'] } },
			},
			{
				displayName: 'Cost (USD)',
				name: 'usd',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 10000, numberPrecision: 6 },
				default: 0,
				required: true,
				description: 'What it costs, in US dollars',
				displayOptions: { show: { operation: ['charge', 'settle'] }, hide: { priceFrom: ['list'] } },
			},
			{
				displayName: 'Most It Could Cost (USD)',
				name: 'maxUsd',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 10000, numberPrecision: 6 },
				default: 0.5,
				required: true,
				description: 'The highest the tool call could cost, in US dollars',
				displayOptions: { show: { operation: ['hold'] }, hide: { priceFrom: ['list'] } },
			},
			{
				displayName: 'Hold ID',
				name: 'holdId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'req_...',
				description: 'The ID returned by Hold Spend',
				displayOptions: { show: { operation: ['settle', 'release'] } },
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Customer ID',
						name: 'customer',
						type: 'string',
						default: '',
						description:
							'Your own ID for the end customer, to apply per-customer limits. Never an email address.',
					},
					{
						displayName: 'Hold For (Minutes)',
						name: 'ttlMinutes',
						type: 'number',
						typeOptions: { minValue: 1, maxValue: 1440 },
						default: 15,
						description:
							'A hold that is never settled or released is charged in full when it expires',
						displayOptions: { show: { '/operation': ['hold'] } },
					},
					{
						displayName: 'Run ID',
						name: 'run',
						type: 'string',
						default: '',
						description:
							'Your own ID for this run, to apply per-run limits. The n8n execution ID works well.',
					},
					{
						displayName: 'Send Only Once ID',
						name: 'once',
						type: 'string',
						default: '',
						description:
							'Your own ID for something that must only be paid for once, such as a Stripe event ID. A second Charge or Hold with the same ID in 7 days is stopped and not charged.',
						displayOptions: { show: { '/operation': ['charge', 'hold'] } },
					},
					{
						displayName: 'Step',
						name: 'step',
						type: 'string',
						default: '',
						description: 'Your own name for this step, shown in Runs',
					},
					{
						displayName: 'When Xpenvo Refuses',
						name: 'onRefusal',
						type: 'options',
						default: 'output',
						options: [
							{
								name: 'Output the Reason',
								value: 'output',
								description:
									'Continue with allowed: false and the reason, so an IF node can branch',
							},
							{
								name: 'Stop the Workflow With an Error',
								value: 'error',
								description: 'Fail this node with the reason',
							},
						],
						displayOptions: { show: { '/operation': ['charge', 'hold'] } },
					},
				],
			},
		],
	};

	methods = {
		loadOptions: {
			async getTools(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const creds = await this.getCredentials('xpenvoApi');
				const base = String(creds.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
				const { tools } = (await this.helpers.httpRequestWithAuthentication.call(this, 'xpenvoApi', {
					url: `${base}/v1/xpenvo/prices/tools`,
					json: true,
				})) as {
					tools: Array<{ id: string; name: string; price: string; priced: boolean; fields: string[] }>;
				};
				return tools
					.filter((t) => t.priced)
					.map((t) => ({
						name: t.name,
						value: t.id,
						description: t.price + (t.fields.length ? `. Settings: ${t.fields.join(', ')}` : ''),
					}));
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const out: INodeExecutionData[] = [];
		const creds = await this.getCredentials('xpenvoApi');
		const base = String(creds.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');

		for (let i = 0; i < items.length; i++) {
			try {
				const op = this.getNodeParameter('operation', i) as string;
				const opts = this.getNodeParameter('options', i, {}) as IDataObject;
				const headers: IDataObject = {};
				for (const [field, name] of LABEL_HEADERS) {
					const value = String(opts[field] ?? '').trim();
					if (!value) continue;
					if (!TAG.test(value) || value.includes('@')) {
						throw new NodeOperationError(
							this.getNode(),
							`${field} must be your own id: 1-64 letters, digits or _ . : - (never an email address)`,
							{ itemIndex: i },
						);
					}
					headers[name] = value;
				}
				const once = String(opts.once ?? '').trim();
				if (once && (op === 'charge' || op === 'hold')) {
					if (!ONCE.test(once)) {
						throw new NodeOperationError(
							this.getNode(),
							'Send Only Once ID must be 1-128 letters, digits or _ . : / - (for example a Stripe event ID)',
							{ itemIndex: i },
						);
					}
					headers['X-Xpenvo-Once'] = once;
				}

				let method: IHttpRequestMethods = 'GET';
				let path = '/v1/xpenvo/status';
				let body: IDataObject | undefined;
				if (
					(op === 'charge' || op === 'hold') &&
					this.getNodeParameter('priceFrom', i, 'own') === 'list'
				) {
					const tool = String(this.getNodeParameter('tool', i)).trim();
					if (!tool) {
						throw new NodeOperationError(this.getNode(), 'Choose a tool from the list', {
							itemIndex: i,
						});
					}
					const settings = this.getNodeParameter('toolOptions', i, {}) as {
						setting?: Array<{ name: string; value: string }>;
					};
					const options: IDataObject = {};
					for (const { name, value } of settings.setting ?? []) {
						if (name.trim()) options[name.trim()] = String(value).trim();
					}
					method = 'POST';
					path = '/v1/xpenvo/spend';
					body = { tool, options };
					if (op === 'hold') {
						body.hold = true;
						body.ttlMinutes = Number(opts.ttlMinutes ?? 15);
					}
				} else if (op === 'charge' || op === 'hold') {
					const label = String(this.getNodeParameter('label', i)).trim();
					if (!LABEL.test(label)) {
						throw new NodeOperationError(
							this.getNode(),
							'Label: 1-64 letters, digits or _ . : / -',
							{
								itemIndex: i,
							},
						);
					}
					method = 'POST';
					path = '/v1/xpenvo/spend';
					body =
						op === 'charge'
							? { label, usd: this.getNodeParameter('usd', i) as number }
							: {
									label,
									maxUsd: this.getNodeParameter('maxUsd', i) as number,
									ttlMinutes: Number(opts.ttlMinutes ?? 15),
								};
				} else if (op === 'settle' || op === 'release') {
					const id = String(this.getNodeParameter('holdId', i)).trim();
					if (!HOLD_ID.test(id)) {
						throw new NodeOperationError(
							this.getNode(),
							'Hold ID must be the id returned by Hold Spend (req_...)',
							{ itemIndex: i },
						);
					}
					method = op === 'settle' ? 'POST' : 'DELETE';
					path = `/v1/xpenvo/spend/${id}`;
					if (op === 'settle') body = { usd: this.getNodeParameter('usd', i) as number };
				}

				const res = (await this.helpers.httpRequestWithAuthentication.call(this, 'xpenvoApi', {
					method,
					url: base + path,
					headers,
					body,
					json: true,
					returnFullResponse: true,
					ignoreHttpStatusErrors: true,
				})) as { statusCode: number; headers?: IDataObject; body?: unknown };

				const status = res.statusCode;
				const data = (res.body && typeof res.body === 'object' ? res.body : {}) as IDataObject;
				const code = header(res.headers, 'X-Xpenvo-Error') ?? null;

				if (status >= 200 && status < 300) {
					out.push({
						json: op === 'status' ? data : { allowed: true, ...data },
						pairedItem: { item: i },
					});
					continue;
				}

				const apiError = data.error as IDataObject | undefined;
				const message =
					(typeof apiError?.message === 'string' && apiError.message) ||
					(code && REASONS[code]) ||
					`Xpenvo answered ${status}`;
				const refusal: IDataObject = { allowed: false, status, reason: code, message };
				const approval = header(res.headers, 'X-Xpenvo-Approval');
				if (approval) refusal.approvalId = approval;

				const soft =
					(op === 'charge' || op === 'hold') &&
					(opts.onRefusal ?? 'output') === 'output' &&
					status !== 401 &&
					status !== 400;
				if (soft) {
					out.push({ json: refusal, pairedItem: { item: i } });
					continue;
				}
				throw new NodeOperationError(this.getNode(), message, {
					itemIndex: i,
					description: code ? `Xpenvo reason: ${code}` : undefined,
				});
			} catch (error) {
				if (this.continueOnFail()) {
					out.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
					continue;
				}
				// Keeps a NodeOperationError as it is; wraps anything else.
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}
		return [out];
	}
}
