import type { EngineId } from '@shared/events'

export function getEngineDisplayName(engine: EngineId): string {
  switch (engine) {
    case 'agy':
      return 'Antigravity'
    case 'codex':
      return 'Codex'
    case 'workbuddy':
      return 'WorkBuddy'
  }
}

export function getEngineShortLabel(engine: EngineId): string {
  switch (engine) {
    case 'agy':
      return 'AGY'
    case 'codex':
      return 'Codex'
    case 'workbuddy':
      return 'WorkBuddy'
  }
}

export function getEngineBadgeText(engine: EngineId): string {
  switch (engine) {
    case 'agy':
      return 'AGY'
    case 'codex':
      return 'CDX'
    case 'workbuddy':
      return 'WB'
  }
}

export function getEngineUpperBadgeText(engine: EngineId): string {
  switch (engine) {
    case 'agy':
      return 'AGY'
    case 'codex':
      return 'CODEX'
    case 'workbuddy':
      return 'WORKBUDDY'
  }
}
