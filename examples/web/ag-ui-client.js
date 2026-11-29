import { marked } from 'marked';

export { HttpAgent } from '@ag-ui/client';
export const lexMarkdown = source => marked.lexer(source, { gfm: true });
