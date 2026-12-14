#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createSeatServer } from "./seat-server.js";

await createSeatServer().connect(new StdioServerTransport());
