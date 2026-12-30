import {
  getLocalStatus,
  inspectLocalModel,
  openInDesktop,
  refreshLocalModel,
  runLocalDax,
} from './lib/local.js';
import { executeService, getServiceStatus } from './lib/service.js';
import {
  PLUGIN_NAME,
  PLUGIN_VERSION,
  errorFromException,
  presentCall,
  renderPowerBiValue,
} from './lib/shared.js';

export const name = 'powerbi-control';
export const inject = ['tools'];

const NO_ARGS = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

const OUTPUT = {
  schema: {},
  render: renderPowerBiValue,
};

function guarded(handler) {
  return async (args, exec) => {
    try {
      return await handler(args && typeof args === 'object' ? args : {}, exec);
    } catch (error) {
      return errorFromException(error);
    }
  };
}

const pbiStatusTool = {
  name: 'pbi_status',
  description:
    'Check the Power BI environment before local or cloud operations: installed Power BI Desktop, running windows, live local model ports, available ADOMD/tabular libraries, and cloud credential configuration. Local and cloud sections report independently, so call this first when another pbi_* tool fails.',
  parameters: NO_ARGS,
  output: OUTPUT,
  presentCall: (args) => presentCall('Check Power BI environment', args),
  execute: guarded(async () => {
    let local;
    try {
      local = await getLocalStatus();
    } catch (error) {
      local = errorFromException(error, 'LOCAL_STATUS_ERROR');
    }
    const service = getServiceStatus(process.env);
    return {
      ok: true,
      plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
      local,
      service,
    };
  }),
};

const pbiOpenTool = {
  name: 'pbi_open',
  description:
    'Open a .pbix, .pbit, or .pbip file in Power BI Desktop, or open a blank report when path is omitted. Waits for the new local model to listen, then returns its port and database so pbi_model, pbi_dax, and pbi_refresh can use it immediately. If the model is not ready within waitSeconds, returns MODEL_NOT_READY with launched=true; follow up with pbi_status instead of launching the same file again.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Absolute path to an existing .pbix, .pbit, or .pbip file. Omit to open a blank report.',
      },
      waitSeconds: {
        type: 'integer',
        default: 10,
        description: 'Seconds to wait for the new local model to listen (1-30, default 10).',
      },
    },
    additionalProperties: false,
  },
  output: OUTPUT,
  presentCall: (args) => presentCall('Open in Power BI Desktop', args),
  execute: guarded((args) => openInDesktop(args)),
  timeoutMs: 75000,
};

const pbiModelTool = {
  name: 'pbi_model',
  description:
    "Inspect the live Power BI Desktop model without changing it. mode=summary lists tables and counts; mode=table returns one table's columns, measures, and relationships; mode=measures searches measures and returns their DAX; mode=relationships returns the relationship graph. Read-only.",
  parameters: {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        enum: ['summary', 'table', 'measures', 'relationships'],
        default: 'summary',
        description: 'What to inspect. summary lists tables and counts; table requires table; measures accepts optional search; relationships lists relationships.',
      },
      table: {
        type: 'string',
        description: 'Exact table name (case-insensitive). Required when mode=table; ignored otherwise.',
      },
      search: {
        type: 'string',
        description: 'Case-insensitive substring filter for mode=measures across measure name, DAX, description, and table.',
      },
      port: {
        type: 'integer',
        description: 'Local model port from pbi_status. Omit when exactly one live Power BI Desktop model exists.',
      },
    },
    additionalProperties: false,
  },
  output: OUTPUT,
  presentCall: (args) => presentCall('Inspect Power BI model', args),
  execute: guarded((args) => inspectLocalModel(args)),
  timeoutMs: 40000,
};

const pbiDaxTool = {
  name: 'pbi_dax',
  description:
    'Run a read-only DAX calculation query (EVALUATE or DEFINE) against the live Power BI Desktop model and return a bounded table. Aggregate in DAX so results stay small; rows beyond maxRows are dropped and truncated=true is returned. The query is read-only and never changes the model.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'A DAX query beginning with EVALUATE or DEFINE. Reference tables and measures from pbi_model.',
      },
      maxRows: {
        type: 'integer',
        default: 100,
        description: 'Maximum rows to return (1-500, default 100). The result is flagged truncated when more rows are available.',
      },
      port: {
        type: 'integer',
        description: 'Local model port from pbi_status. Omit when exactly one live Power BI Desktop model exists.',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  output: OUTPUT,
  presentCall: (args) => presentCall('Run local DAX query', args),
  execute: guarded((args) => runLocalDax(args)),
  timeoutMs: 130000,
};

const pbiRefreshTool = {
  name: 'pbi_refresh',
  description:
    "Refresh the live Power BI Desktop model, or one table, using the local engine. Blocks until the engine finishes. This changes the in-memory model data, so use it only when a refresh is requested or clearly needed; success returns persisted=false and saveHint because the report file must still be saved in Power BI Desktop to persist the refreshed data and any unsaved edits.",
  parameters: {
    type: 'object',
    properties: {
      table: {
        type: 'string',
        description: 'Optional exact table name to refresh. Omit to refresh the whole model.',
      },
      refreshType: {
        type: 'string',
        enum: ['full', 'automatic', 'dataOnly', 'calculate', 'clearValues', 'add', 'defragment', 'indexes'],
        default: 'full',
        description: 'Tabular refresh type (default full). full refreshes data and recalculates dependents.',
      },
      port: {
        type: 'integer',
        description: 'Local model port from pbi_status. Omit when exactly one live Power BI Desktop model exists.',
      },
      timeoutSeconds: {
        type: 'integer',
        default: 240,
        description: 'Maximum time to wait for the local refresh (10-570 seconds, default 240).',
      },
    },
    additionalProperties: false,
  },
  output: OUTPUT,
  presentCall: (args) => presentCall('Refresh local Power BI model', args),
  execute: guarded((args) => refreshLocalModel(args)),
  timeoutMs: 600000,
};

const pbiServiceTool = {
  name: 'pbi_service',
  description:
    "Call Power BI Service (cloud) REST APIs. Actions: list_workspaces (optional search); list_items (workspaceId, optional itemType and search); execute_dax (datasetId, query, optional workspaceId and maxRows); refresh (datasetId, optional workspaceId and refreshType; submits asynchronously, returns accepted=true and completed=false, so check refresh_history); refresh_history (datasetId, optional workspaceId and top); export_report (reportId; optional workspaceId, format, pageName, outputPath). Lists and client-side searches cover at most the first 200 items; check truncated. workspaceId omitted means My workspace where the API supports it. Authentication uses POWERBI_ACCESS_TOKEN, or POWERBI_TENANT_ID + POWERBI_CLIENT_ID + POWERBI_CLIENT_SECRET as a service principal; tokens stay in the host process.",
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list_workspaces', 'list_items', 'execute_dax', 'refresh', 'refresh_history', 'export_report'],
        description: 'Cloud operation to perform.',
      },
      search: {
        type: 'string',
        description: 'Optional case-insensitive substring filter for list_workspaces or list_items.',
      },
      workspaceId: {
        type: 'string',
        description: 'Workspace ID. Required for list_items; optional for the other actions (omit for My workspace where supported).',
      },
      itemType: {
        type: 'string',
        description: 'Optional item type filter for list_items: Report, Dataset, SemanticModel, Dashboard, Dataflow, or Workbook. Omit to list all item types.',
      },
      datasetId: {
        type: 'string',
        description: 'Semantic model / dataset ID. Required for execute_dax, refresh, and refresh_history.',
      },
      reportId: {
        type: 'string',
        description: 'Report ID. Required for export_report.',
      },
      query: {
        type: 'string',
        description: 'DAX query for execute_dax. Must begin with EVALUATE or DEFINE and return one table.',
      },
      maxRows: {
        type: 'integer',
        default: 100,
        description: 'Maximum DAX result rows to return for execute_dax (1-500, default 100).',
      },
      refreshType: {
        type: 'string',
        enum: ['default', 'full', 'automatic', 'dataOnly', 'calculate', 'clearValues', 'defragment'],
        description: 'Refresh mode for refresh. default sends a standard refresh; the others request enhanced refresh and may require Premium/PPU/Fabric capacity.',
      },
      top: {
        type: 'integer',
        default: 5,
        description: 'Number of recent refresh runs to return for refresh_history (1-20, default 5).',
      },
      format: {
        type: 'string',
        enum: ['PDF', 'PPTX', 'PNG'],
        default: 'PDF',
        description: 'Export format for export_report (default PDF).',
      },
      pageName: {
        type: 'string',
        description: 'Optional report page name to export for export_report. Omit to export the whole report.',
      },
      outputPath: {
        type: 'string',
        description: 'Optional absolute file or directory path for the exported file. When omitted, the file goes to POWERBI_EXPORT_DIR or the system temp folder.',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: OUTPUT,
  presentCall: (args) => presentCall('Power BI Service request', args),
  execute: guarded((args, exec) => executeService(args, { signal: exec?.signal })),
  timeoutMs: 600000,
};

export function buildTools() {
  return [
    pbiStatusTool,
    pbiOpenTool,
    pbiModelTool,
    pbiDaxTool,
    pbiRefreshTool,
    pbiServiceTool,
  ];
}

export function apply(ctx) {
  for (const tool of buildTools()) {
    ctx.effect(() => ctx.tools.register(tool), `powerbi-control: ${tool.name}`);
  }
  ctx.logger?.info?.(`${PLUGIN_NAME} ${PLUGIN_VERSION}: ready (6 tools registered)`);
}
