import { glob } from 'glob';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { TextDocument } from 'vscode-languageserver-textdocument';
import type { Diagnostic, Hover } from 'vscode-languageserver-types';
import { URI } from 'vscode-uri';

import { isRelativePath } from 'yaml-language-server/out/src/languageservice/utils/paths.js';
import { YAMLHover } from 'yaml-language-server/out/src/languageservice/services/yamlHover.js';
import { YAMLSchemaService } from 'yaml-language-server/out/src/languageservice/services/yamlSchemaService.js';
import { YAMLValidation } from 'yaml-language-server/out/src/languageservice/services/yamlValidation.js';
import { WorkspaceContextService } from 'yaml-language-server/out/src/languageservice/yamlLanguageService.js';

import { createSchemaRequestHandler } from './schema-handler';
import { readJson } from './util';

export class ConsoleTelemetry {
    constructor() {}

    send(event: unknown): void {
        console.error('send:', event);
    }
    sendError(name: string, properties: unknown): void {
        console.error('sendError:', name, properties);
    }
    sendTrack(name: string, properties: unknown): void {
        console.error('sendTrack:', name, properties);
    }
}

export interface SchemaMapping {
    [uri: string]: string[] | string;
}

export interface BaseSettings {
    yamlVersion?: '1.1' | '1.2';
}

export interface SettingsWithRoot extends BaseSettings {
    rootDir: string;
    schemaMapping?: SchemaMapping;
}

export interface SettingsWithSchema extends BaseSettings {
    schema: string;
}

export type Settings = SettingsWithRoot | SettingsWithSchema;

function hasRootDir(settings?: Settings): settings is SettingsWithRoot {
    return (settings as SettingsWithRoot)?.rootDir !== undefined;
}

function hasSchema(settings?: Settings): settings is SettingsWithSchema {
    return (settings as SettingsWithSchema)?.schema !== undefined;
}

interface FileValidationResult {
    filePath: string;
    error: {
        diag: Diagnostic;
        hover: Hover | null;
    }[];
}

/**
 * Validates YAML files given with the specified settings.
 * @param files Paths to files to validate.
 * @param settings Settings defining how the files should be validated, and against which schemas.
 * @returns A list errors found in the files.
 */
export async function getValidationResults(files: string[], settings?: Settings): Promise<FileValidationResult[]> {
    let workspaceContext: WorkspaceContextService | undefined;
    let schemaMapping: SchemaMapping = {};
    let rootPath: string | undefined;

    if (hasRootDir(settings)) {
        rootPath = settings.rootDir;
        workspaceContext = {
            resolveRelativePath: (relativePath: string, resource: string) => new URL(relativePath, resource).toString(),
        };

        if (settings.schemaMapping) {
            schemaMapping = settings.schemaMapping;
        } else {
            const settingsPath = path.join(settings.rootDir, '.vscode', 'settings.json');
            if (fs.existsSync(settingsPath)) {
                schemaMapping = readJson(settingsPath)['yaml.schemas'];
            }
        }
    } else if (hasSchema(settings)) {
        schemaMapping = {
            [settings.schema]: '*',
        };

        workspaceContext = {
            resolveRelativePath: (relativePath: string, resource: string) => {
                return path.join(path.dirname(resource), relativePath);
            },
        };
    }

    const schemaService = new YAMLSchemaService(createSchemaRequestHandler(rootPath), workspaceContext);

    for (const uri in schemaMapping) {
        const schemaUri = rootPath && isRelativePath(uri) ? URI.file(path.resolve(rootPath, uri)).toString() : uri;
        schemaService.addSchemaPriority(schemaUri, 0);

        let patterns = schemaMapping[uri];
        if (!(patterns instanceof Array)) {
            patterns = [patterns];
        }
        schemaService.registerExternalSchema(schemaUri, patterns);
    }

    const telemetry = new ConsoleTelemetry();
    const yamlValidation = new YAMLValidation(schemaService, telemetry);
    yamlValidation.configure({
        validate: true,
        yamlVersion: settings?.yamlVersion ?? '1.2',
        disableAdditionalProperties: false,
        customTags: [],
    });
    const yamlHover = new YAMLHover(schemaService, telemetry);

    return await Promise.all(
        files.map(async (relativePath: string) => {
            const filePath = rootPath ? path.join(rootPath, relativePath) : relativePath;
            const absolutePath = path.resolve(filePath);
            const doc = TextDocument.create(
                URI.file(absolutePath).toString(),
                'yaml',
                0,
                fs.readFileSync(filePath).toString(),
            );

            const diagnostics = await yamlValidation.doValidation(doc);
            const hovers = await Promise.all(diagnostics.map((diag) => yamlHover.doHover(doc, diag.range.start)));
            return {
                filePath,
                error: diagnostics.map((diagnostics, index) => ({
                    diag: diagnostics,
                    hover: hovers[index],
                })),
            };
        }),
    ).then((rs) => rs.filter((r) => r.error.length > 0));
}

/**
 * Validates the files with the given settings.
 * @param files Paths to files to validate.
 * @param settings Settings defining how the files should be validated, and against which schemas.
 * @returns A list errors found in the files.
 */
async function validateAndOutput(files: string[], settings: Settings) {
    console.log(`Validating ${files.length} YAML files.`);
    const results = await getValidationResults(files, settings);

    if (results.length == 0) {
        console.log(`Validation complete.`);
        return;
    }

    console.error('Found invalid files:');
    for (const result of results) {
        for (const error of result.error) {
            const { diag } = error;
            const sourceMessage = diag.source ? ` ${diag.source}` : '';
            console.error(
                `${result.filePath}:${diag.range.start.line + 1}:${diag.range.start.character + 1}: ${
                    diag.message
                }${sourceMessage}`,
            );
        }
    }

    return results;
}

/**
 * Validates all YAML files found in the given directory.
 * It will automatically use the schema mapping in .vscode/settings.json, if present.
 * @param rootDir Path to root directory containing the YAML files to be validated.
 * @param excludePatterns List of glob patterns for YAML files to be excluded from validation.
 * @returns A list errors found in the files.
 */
export async function validateDirectory(
    settings: BaseSettings,
    rootDir: string,
    excludePatterns: string[],
    schemaMapping?: SchemaMapping,
) {
    console.log(`Looking for YAML files to validate at: ${rootDir}`);
    const filePaths = await glob('**/*.{yml,yaml}', {
        cwd: rootDir,
        nodir: true,
        dot: true,
        ignore: excludePatterns,
    });

    return validateAndOutput(filePaths, { ...settings, rootDir, schemaMapping });
}

/**
 * Validates any files matching the given pattern(s) against the given schema.
 * @param schema Path to schema file.
 * @param patterns List of glob patterns to files to validate with the given schema.
 * @returns A list errors found in the files.
 */
export async function validateWithSchema(settings: BaseSettings, schema: string, ...patterns: string[]) {
    const files = await Promise.all(patterns.map((pattern) => glob(pattern, { nodir: true }))).then((filesArrays) =>
        filesArrays.flat(),
    );

    return validateAndOutput(files, { ...settings, schema });
}
