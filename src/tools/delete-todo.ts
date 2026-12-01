import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CalDAVError } from "ts-caldav";
import { z } from "zod";
import type { Accounts } from "../accounts.js";
import { hrefFor } from "./caldav-href.js";

interface DeleteTodoInput {
	calendarUrl: string;
	uid: string;
}

export const deleteTodoDefinition = {
	description: "Deletes a task (VTODO) in the calendar specified by its URL",
	inputSchema: {
		calendarUrl: z.string(),
		uid: z
			.string()
			.describe("Unique identifier of the todo to delete (from list_todos)"),
	},
	name: "delete_todo",
	returns: "Confirmation message when the todo is successfully deleted",
} as const;

export function registerDeleteTodo(accounts: Accounts, server: McpServer) {
	server.registerTool(
		deleteTodoDefinition.name,
		{
			description: deleteTodoDefinition.description,
			inputSchema: deleteTodoDefinition.inputSchema,
		},
		async (args: DeleteTodoInput) => {
			const { uid } = args;
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);
			// Map a missing object onto the same friendly message complete_todo and
			// update_todo raise, so all three todo tools report a missing task the
			// same way. (delete_event still surfaces the raw transport error; the
			// event family is left as-is.) Non-404 failures propagate untouched.
			let etag: string;
			try {
				etag = await client.getETag(hrefFor(calendarUrl, uid));
			} catch (error) {
				if (error instanceof CalDAVError && error.status === 404) {
					throw new Error(`Todo not found: ${uid}`, { cause: error });
				}
				throw error;
			}
			await client.deleteTodo(calendarUrl, uid, etag);

			return {
				content: [{ text: "Todo deleted", type: "text" }],
			};
		}
	);
}
