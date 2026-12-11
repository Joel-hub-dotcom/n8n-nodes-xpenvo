import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

/** The Xpenvo key an n8n workflow uses with Xpenvo Agents. Stored encrypted by n8n, never by Xpenvo. */
export class XpenvoApi implements ICredentialType {
	name = 'xpenvoApi';

	displayName = 'Xpenvo Agents API';

	icon = { light: 'file:xpenvo.svg', dark: 'file:xpenvo.dark.svg' } as const;

	documentationUrl = 'https://agents.xpenvo.com/guides/n8n-spending-limit';

	properties: INodeProperties[] = [
		{
			displayName: 'Xpenvo Key',
			name: 'agentKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			placeholder: 'xpv_...',
			description:
				'Your Xpenvo key (xpv_...). Create one under Xpenvo keys at https://agents.xpenvo.com/app. It belongs to a budget with a hard limit.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://agents.xpenvo.com',
			description: 'Leave as it is unless Xpenvo support gave you another address',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: { headers: { 'X-Xpenvo-Key': '={{$credentials.agentKey}}' } },
	};

	// Free, changes nothing: answers whether the key is valid and what it can still spend.
	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl.replace(/\\/+$/, "")}}',
			url: '/v1/xpenvo/status',
			method: 'GET',
		},
	};
}
