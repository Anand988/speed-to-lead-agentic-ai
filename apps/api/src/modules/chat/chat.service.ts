// apps/api/src/modules/chat/chat.service.ts
import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { QueueService } from '../queue/queue.service.js';
import { Lead, LeadStatus } from '../lead/lead.entity.js';
import { Message } from '../consumer-chat/message.entity.js';
import { VerticalEntity, VerticalMetadataConfig } from '../tenant/entities/vertical.entity.js';
import { BusinessEntity } from '../tenant/entities/business.entity.js';
import { ServiceEntity } from '../tenant/entities/service.entity.js';
import { DeepSeekExtractorService } from './deepseek-extractor.service.js';
import { VerticalPromptService } from '../consumer-chat/vertical-prompt.service.js';
import { CANONICAL_INTENTS, normalizeIntent } from './chat-intents.constants.js';
import { ChatCacheService } from './chat-cache.service.js';
import { LocalityEntity } from '../tenant/entities/locality.entity.js';
import { ChatGuardService } from './chat-guard.service.js';
import type {
  BacktrackTargetState,
  ChatState,
  CollectedData,
  LastPromptMeta,
} from './chat-guard.types.js';
import { ChatStage1Service } from './chat-stage1.service.js';
import { MoreThanOrEqual } from 'typeorm';
import { Appointment } from '../appointments/appointment.entity.js';
import { ChatStage2Service, Stage2SlotOption } from './chat-stage2.service.js';
import { dedupeServices } from '../../common/utils/dedupe-services.utils.js';

export interface CachedLocalityNode {
  name: string;
  aliases: string[];
  parentCity: string;
  postalCodes: string[];
}

const VENDOR_CACHE_TTL_SECONDS = 300;
const DEFAULT_PROPERTY_SIZE_OPTIONS = [
  '1BHK',
  '2BHK',
  '3BHK',
  '4BHK',
  'Commercial / Large Property',
];

export interface CachedVendorSummary {
  id: string;
  name: string;
  rating: number;
  locality: string;
  serviceAreas: string[];
  matchType?: 'direct' | 'city_fallback';
}

export interface CachedVerticalVendors {
  businesses: CachedVendorSummary[];
  localities: string[];
}

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  constructor(
    private readonly chatStage1Service: ChatStage1Service,
    private readonly chatGuardService: ChatGuardService,
    private readonly queueService: QueueService,
    private readonly deepSeekExtractorService: DeepSeekExtractorService,
    private readonly verticalPromptService: VerticalPromptService,
    private readonly chatCacheService: ChatCacheService,
    @InjectRepository(Appointment)
    private readonly appointmentRepository: Repository<Appointment>,
    private readonly chatStage2Service: ChatStage2Service,
    @InjectRepository(Lead)
    private readonly leadRepository: Repository<Lead>,
    @InjectRepository(Message)
    private readonly messageRepository: Repository<Message>,
    @InjectRepository(VerticalEntity)
    private readonly verticalRepository: Repository<VerticalEntity>,
    @InjectRepository(BusinessEntity)
    private readonly businessRepository: Repository<BusinessEntity>,
    @InjectRepository(ServiceEntity)
    private readonly serviceRepository: Repository<ServiceEntity>,
    @InjectRepository(LocalityEntity)
    private readonly localityRepository: Repository<LocalityEntity>,
  ) { }

  private normalizeLocalityKey(locality: string): string {
    return locality
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  private formatPackageLabel(item: unknown): string {
    if (typeof item === 'string') {
      return item.trim();
    }
    if (!item || typeof item !== 'object') {
      return '';
    }

    const obj = item as Record<string, any>;
    const rawName =
      obj.label ??
      obj.name ??
      obj.title ??
      obj.serviceName ??
      obj.packageName ??
      '';
    const name = String(rawName).trim();
    if (!name || name === '[object Object]') {
      return '';
    }

    const price = obj.price ?? obj.amount;
    if (price !== undefined && price !== null && price !== '' && !/\(₹/.test(name)) {
      const numeric = Number(price);
      if (Number.isFinite(numeric)) {
        return `${name} (₹${numeric.toFixed(2)})`;
      }
    }

    return name;
  }

  private dedupeLabels(items: unknown[]): string[] {
    if (!Array.isArray(items)) return [];

    const seen = new Set<string>();
    const result: string[] = [];

    for (const item of items) {
      const raw = this.formatPackageLabel(item);
      if (!raw) continue;

      const normalized = raw
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\(₹(\d+)\)/g, '(₹$1.00)');

      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;

      seen.add(key);
      result.push(normalized);
    }

    return result;
  }

  private async resolveVendorPackages(
    selectedVendorId: string | undefined,
    extractedData: Record<string, any>,
  ): Promise<string[]> {
    const vendorId = String(selectedVendorId || '').trim();
    const cachedByVendor =
      vendorId &&
        extractedData.vendorPackagesById &&
        typeof extractedData.vendorPackagesById === 'object'
        ? extractedData.vendorPackagesById[vendorId]
        : undefined;

    const rawItems: unknown[] = [];

    if (vendorId && typeof (this as any).getVendorServicePackages === 'function') {
      const catalogPackages = await (this as any).getVendorServicePackages(vendorId);
      if (Array.isArray(catalogPackages) && catalogPackages.length > 0) {
        rawItems.push(...catalogPackages);
      }
    }

    if (rawItems.length === 0 && Array.isArray(cachedByVendor)) {
      rawItems.push(...cachedByVendor);
    }

    if (rawItems.length === 0 && Array.isArray(extractedData.availableServices)) {
      rawItems.push(...extractedData.availableServices);
    }

    const deduped = this.dedupeLabels(rawItems);

    if (vendorId && deduped.length > 0) {
      extractedData.vendorPackagesById = {
        ...(extractedData.vendorPackagesById &&
          typeof extractedData.vendorPackagesById === 'object'
          ? extractedData.vendorPackagesById
          : {}),
        [vendorId]: deduped,
      };
    }

    return deduped;
  }

  private sanitizeQuickReplies(items: unknown[]): string[] {
    if (!Array.isArray(items)) return [];
    const seen = new Set<string>();
    const clean: string[] = [];

    for (const item of items) {
      const label = this.formatPackageLabel(item);
      if (!label) continue;
      const key = label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      clean.push(label);
    }

    return clean;
  }

  private toGuardState(rawState: string): ChatState {
    switch (rawState) {
      case 'DISCOVERY':
        return 'GREETING';
      case 'SERVICE_SELECTION':
        return 'BUSINESS_SERVICE_SELECTION';
      case 'CONTACT_PENDING':
        return 'CUSTOMER_DETAILS_PENDING';
      default:
        return rawState as ChatState;
    }
  }

  private fromBacktrackTarget(target: BacktrackTargetState): string {
    switch (target) {
      case 'BUSINESS_SERVICE_SELECTION':
        return 'SERVICE_SELECTION';
      case 'CUSTOMER_DETAILS_PENDING':
        return 'CONTACT_PENDING';
      default:
        return target;
    }
  }

  private buildGracefulSwitchPrefix(params: {
    kind: 'pin' | 'vendor';
    nextValue: string;
    previousValue?: string;
    hadPriorVendor?: boolean;
    hadPriorServiceOrSlot?: boolean;
  }): string {
    const {
      kind,
      nextValue,
      previousValue,
      hadPriorVendor,
      hadPriorServiceOrSlot,
    } = params;

    if (kind === 'vendor') {
      return previousValue
        ? `Switched from **${previousValue}** to **${nextValue}**. `
        : `Switched to **${nextValue}**. `;
    }

    if (hadPriorServiceOrSlot) {
      return `Updated your location to **${nextValue}** and cleared your previous provider/package selection so availability stays accurate.\n\n`;
    }
    if (hadPriorVendor) {
      return `Updated your location to **${nextValue}** and cleared your previous provider selection.\n\n`;
    }
    return `Updated your location to **${nextValue}**.\n\n`;
  }

  private async resolveStage1Transition(params: {
    verticalSlug: string;
    verticalMeta: VerticalMetadataConfig | null;
    businesses: CachedVendorSummary[];
    extractedData: any;
    istTimeStr: string;
  }): Promise<{
    state: string;
    reply: string;
    quickReplies: string[];
    uiComponentType?: string;
    uiPayload?: any;
    activeQualifierKey?: string;
  }> {
    const { verticalSlug, verticalMeta, businesses, extractedData, istTimeStr } = params;

    // Keep serviceIntent synced with legacy intent
    if (extractedData.intent && !extractedData.serviceIntent) {
      extractedData.serviceIntent = extractedData.intent;
    }

    const nextStep = this.chatStage1Service.determineNextStage1Step(
      verticalMeta,
      extractedData,
    );

    if (nextStep.nextState === 'VERTICAL_QUALIFIER_PENDING') {
      const q = nextStep.pendingQualifier;
      return {
        state: 'VERTICAL_QUALIFIER_PENDING',
        reply: `${q.prompt}\n\n*(IST: ${istTimeStr})*`,
        quickReplies: Array.isArray(q.options) ? [...q.options] : [],
        activeQualifierKey: q.key,
      };
    }

    if (nextStep.nextState === 'LOCALITY_PENDING') {
      return {
        state: 'LOCALITY_PENDING',
        reply: `Understood (**${extractedData.serviceIntent || extractedData.intent}**). Please enter your city, locality, or PIN code where service is required:\n\n*(IST: ${istTimeStr})*`,
        quickReplies: [],
      };
    }

    // READY_FOR_VENDORS -> resolve locality via 4-priority engine
    const rawLocality =
      extractedData.subLocality || extractedData.postalCode || extractedData.locality;
    const dbNodes = await this.getCachedLocalities();
    const resolved = this.chatStage1Service.resolveLocality(String(rawLocality || ''), dbNodes);

    extractedData.subLocality = resolved.subLocality || rawLocality;
    extractedData.resolvedCity = resolved.resolvedCity;
    extractedData.postalCode = resolved.postalCode;
    extractedData.locality = resolved.subLocality || rawLocality;

    const matchingBusinesses = await this.getMatchingVendorsForLocality(
      verticalSlug,
      extractedData.locality as string,
      businesses,
    );

    if (matchingBusinesses.length > 0) {
      extractedData.isServiceable = true;
      return {
        state: 'VENDOR_SELECTION',
        reply: `I found verified providers for **${extractedData.serviceIntent || extractedData.intent}** in **${extractedData.locality}**. Select a provider below or share your contact details:\n\n*(IST: ${istTimeStr})*`,
        quickReplies: [],
        uiComponentType: 'VENDOR_CARDS',
        uiPayload: matchingBusinesses,
      };
    }

    extractedData.isServiceable = false;
    return {
      state: 'EXPANSION_CAPTURE',
      reply: this.formatExpansionReply(
        extractedData.locality as string,
        verticalMeta,
        istTimeStr,
      ),
      quickReplies: [],
      uiComponentType: 'EXPANSION_CAPTURE',
    };
  }

  private buildLastPromptMeta(
    state: string,
    quickReplies: string[] = [],
    uiPayload?: any[],
    activeQualifierKey?: string,
  ): LastPromptMeta {
    const guardState = this.toGuardState(state);
    const options =
      guardState === 'VENDOR_SELECTION' && Array.isArray(uiPayload)
        ? uiPayload.map((b) => ({ id: String(b.id), label: String(b.name) }))
        : quickReplies.map((label) => ({ label }));

    const expectedInputMap: Record<ChatState, LastPromptMeta['expectedInput']> = {
      GREETING: 'INTENT_OR_CLARIFICATION',
      INTENT_CLARIFICATION: 'INTENT_OR_CLARIFICATION',
      VERTICAL_QUALIFIER_PENDING: 'VERTICAL_QUALIFIER',
      LOCALITY_PENDING: 'LOCALITY_OR_PIN',
      EXPANSION_CAPTURE: 'CALLBACK_PHONE',
      VENDOR_SELECTION: 'BUSINESS_SELECTION',
      BUSINESS_SERVICE_SELECTION: 'SERVICE_SELECTION',
      SLOT_OFFER_PENDING: 'SLOT_SELECTION',
      SLOT_SELECTION: 'SLOT_SELECTION',
      CUSTOMER_DETAILS_PENDING: 'CUSTOMER_DETAILS',
      AWAITING_BUSINESS_CONFIRMATION: 'NONE',
      BUSINESS_PROPOSED_RESCHEDULE: 'SLOT_SELECTION',
      OTP_VERIFICATION_PENDING: 'OTP_CODE',
      CALLBACK_CAPTURE: 'CALLBACK_PHONE',
      CONFIRMED: 'NONE',
      COMPLETED: 'NONE',
      CANCELLED: 'NONE',
    };

    return {
      expectedInput: expectedInputMap[guardState] ?? 'NONE',
      options,
      ...(activeQualifierKey ? { activeQualifierKey } : {}),
    };
  }

  private getVerticalDeterministicTerms(
    metadata?: VerticalMetadataConfig | null,
  ): string[] {
    const terms: string[] = [...CANONICAL_INTENTS];
    if (Array.isArray(metadata?.canonicalIntents)) {
      terms.push(...metadata.canonicalIntents);
    }
    if (Array.isArray(metadata?.clarificationSubjects)) {
      terms.push(...metadata.clarificationSubjects);
    }
    if (metadata?.intentAliases && typeof metadata.intentAliases === 'object') {
      terms.push(...Object.keys(metadata.intentAliases));
    }
    return Array.from(new Set(terms.map((t) => String(t).trim()).filter(Boolean)));
  }

  private async getVerticalVendorsCached(verticalSlug: string): Promise<CachedVerticalVendors> {
    const cacheKey = `vendors:${verticalSlug}:__all__`;
    const cached = await this.chatCacheService.getJson<CachedVerticalVendors>(cacheKey);
    if (cached) {
      return cached;
    }

    const [rows, localityNodes] = await Promise.all([
      this.businessRepository.find({
        where: { verticalSlug, isActive: true },
      }),
      this.getCachedLocalities(),
    ]);

    const businesses: CachedVendorSummary[] = rows.map((b) => ({
      id: b.id,
      name: b.name,
      rating: Number(b.rating) || 4.5,
      locality: b.locality,
      serviceAreas: Array.isArray(b.serviceAreas) ? b.serviceAreas : [],
    }));

    const localities = Array.from(
      new Set([
        ...businesses.map((b) => b.locality).filter(Boolean),
        ...businesses.flatMap((b) => b.serviceAreas).filter(Boolean),
        ...localityNodes.map((n) => n.name).filter(Boolean),
      ]),
    );

    const payload: CachedVerticalVendors = { businesses, localities };
    await this.chatCacheService.setJson(cacheKey, payload, VENDOR_CACHE_TTL_SECONDS);
    return payload;
  }

  private async getMatchingVendorsForLocality(
    verticalSlug: string,
    targetLocality: string,
    allBusinesses: CachedVendorSummary[],
  ): Promise<CachedVendorSummary[]> {
    const normalizedLocality = this.normalizeLocalityKey(targetLocality);
    if (!normalizedLocality) return [];

    const cacheKey = `vendors:${verticalSlug}:${normalizedLocality}`;
    const cached = await this.chatCacheService.getJson<CachedVendorSummary[]>(cacheKey);
    if (cached) {
      this.logger.debug(`[Vendor Cache Hit] key="${cacheKey}"`);
      return cached;
    }

    const dbLocalityNodes = await this.getCachedLocalities();
    const trimmedTarget = targetLocality.trim();
    const isUnmappedPin =
      /^\d{6}$/.test(trimmedTarget) &&
      !dbLocalityNodes.some((node) =>
        (node.postalCodes ?? []).some(
          (code) => this.normalizeLocalityKey(code) === normalizedLocality,
        ),
      );

    if (isUnmappedPin) {
      const exactPinVendors = allBusinesses
        .filter((b) => {
          const areas = [b.locality, ...(b.serviceAreas || [])]
            .map((a) => this.normalizeLocalityKey(a))
            .filter(Boolean);
          return areas.includes(normalizedLocality);
        })
        .map((b) => ({
          id: b.id,
          name: b.name,
          rating: Number(b.rating) || 4.5,
          locality: b.locality,
          serviceAreas: b.serviceAreas || [],
          matchType: 'direct' as const,
        }));

      await this.chatCacheService.setJson(cacheKey, exactPinVendors, VENDOR_CACHE_TTL_SECONDS);
      return exactPinVendors;
    }

    const scored: Array<{ vendor: CachedVendorSummary; rank: number }> = [];

    for (const b of allBusinesses) {
      const matchType = this.classifyLocalityMatch(b, targetLocality, dbLocalityNodes);
      if (!matchType) continue;

      scored.push({
        vendor: {
          id: b.id,
          name: b.name,
          rating: Number(b.rating) || 4.5,
          locality: b.locality,
          serviceAreas: b.serviceAreas || [],
          matchType,
        },
        rank: matchType === 'direct' ? 0 : 1,
      });
    }

    scored.sort((a, b) => a.rank - b.rank || (b.vendor.rating || 0) - (a.vendor.rating || 0));
    const matching = scored.map((item) => item.vendor);

    await this.chatCacheService.setJson(cacheKey, matching, VENDOR_CACHE_TTL_SECONDS);
    return matching;
  }

  private escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private matchesAreaCandidate(area: string, candidate: string): boolean {
    if (!area || !candidate) return false;
    if (area === candidate) return true;

    const isNumericPostal = /^\d{4,10}$/.test(candidate);
    if (isNumericPostal) {
      return false;
    }

    const boundaryPattern = new RegExp(`(^|[\\s,/-])${this.escapeRegex(candidate)}([\\s,/-]|$)`);
    return boundaryPattern.test(area);
  }

  private classifyLocalityMatch(
    business: CachedVendorSummary,
    targetLocality: string,
    dbLocalityNodes: CachedLocalityNode[],
  ): 'direct' | 'city_fallback' | null {
    const resolved = this.chatStage1Service.resolveLocality(targetLocality, dbLocalityNodes);
    if (!resolved.normalizedInput) return null;

    const bizAreas = [
      business.locality,
      (business as CachedVendorSummary & { city?: string; postalCode?: string }).city,
      (business as CachedVendorSummary & { city?: string; postalCode?: string }).postalCode,
      ...(business.serviceAreas || []),
    ]
      .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
      .map((a) => this.normalizeLocalityKey(a))
      .filter(Boolean);

    if (bizAreas.length === 0) return null;

    // Gather postal codes linked to the matched sub-locality node as well
    const matchedNode = dbLocalityNodes.find(
      (node) =>
        (resolved.subLocality &&
          this.normalizeLocalityKey(node.name) === this.normalizeLocalityKey(resolved.subLocality)) ||
        (resolved.postalCode &&
          (node.postalCodes ?? []).some(
            (code) => this.normalizeLocalityKey(code) === this.normalizeLocalityKey(resolved.postalCode!),
          )),
    );

    const directCandidates = Array.from(
      new Set(
        [
          resolved.normalizedInput,
          resolved.subLocality ? this.normalizeLocalityKey(resolved.subLocality) : null,
          resolved.postalCode ? this.normalizeLocalityKey(resolved.postalCode) : null,
          ...(matchedNode?.postalCodes ?? []).map((code) => this.normalizeLocalityKey(code)),
        ].filter((v): v is string => Boolean(v)),
      ),
    );

    // 1. Direct match on PIN, sub-locality, or service area
    const isDirectMatch = bizAreas.some((area) =>
      directCandidates.some((cand) => this.matchesAreaCandidate(area, cand)),
    );
    if (isDirectMatch) {
      return 'direct';
    }

    // 2. City-level fallback (runs even when a sub-locality or PIN was resolved)
    if (resolved.resolvedCity) {
      const normCity = this.normalizeLocalityKey(resolved.resolvedCity);
      const isCityFallback = bizAreas.some(
        (area) => area === normCity || this.matchesAreaCandidate(area, normCity),
      );
      if (isCityFallback) {
        return 'city_fallback';
      }
    }

    return null;
  }

  async invalidateVendorCache(verticalSlug: string): Promise<number> {
    return this.chatCacheService.delByPrefix(`vendors:${verticalSlug}:`);
  }

  async invalidateLocalityCache(): Promise<number> {
    const deletedLocalities = await this.chatCacheService.delByPrefix('localities:');
    const deletedVendors = await this.chatCacheService.delByPrefix('vendors:');
    return deletedLocalities + deletedVendors;
  }

  private matchDeterministicInput(
    userMessage: string,
    currentState: string,
    dbLocalities: string[],
    currentData: any,
    metadata?: VerticalMetadataConfig | null,
  ): { handled: boolean; data: any } {
    const trimmed = userMessage.trim();
    const lower = trimmed.toLowerCase();

    // 1. Late states never need LLM extraction
    if (
      [
        'VERTICAL_QUALIFIER_PENDING',
        'EXPANSION_CAPTURE',
        'VENDOR_SELECTION',
        'SERVICE_SELECTION',
        'SLOT_SELECTION',
        'CONTACT_PENDING',
      ].includes(currentState)
    ) {
      return { handled: true, data: currentData };
    }

    // 2. Simple greeting or unrealistic property size (when enabled for vertical)
    if (this.isSimpleGreeting(trimmed) || this.getUnrealisticPropertySizeValue(trimmed, metadata) !== null) {
      return {
        handled: true,
        data: {
          ...currentData,
          outOfVertical: false,
          clarificationNeeded: false,
          extractionFailed: false,
        },
      };
    }

    // 3. Exact match on vertical-configured or baseline intent / quick-reply
    const mappedIntent = normalizeIntent(trimmed, metadata);
    if (mappedIntent) {
      return {
        handled: true,
        data: {
          ...currentData,
          intent: mappedIntent,
          outOfVertical: false,
          clarificationNeeded: false,
          extractionFailed: false,
        },
      };
    }

    // 3b. Deterministic match on DB-configured clarificationSubjects (e.g., "sofa", "carpet")
    const subjects = metadata?.clarificationSubjects;
    if (Array.isArray(subjects) && subjects.length > 0) {
      const matchedSubject = subjects.find(
        (s) => s.trim().toLowerCase() === lower,
      );
      if (matchedSubject) {
        return {
          handled: true,
          data: {
            ...currentData,
            subject: trimmed,
            clarificationNeeded: true,
            outOfVertical: false,
            extractionFailed: false,
          },
        };
      }
    }

    // 3c. Deterministic match when user clicks a rendered clarificationActionTemplate chip
    const templates = metadata?.clarificationActionTemplates;
    if (Array.isArray(templates) && templates.length > 0) {
      const subjectForTpl = String(currentData?.subject || '').trim();
      const renderedActions = templates
        .map((tpl) => tpl.replace(/\{subject\}/gi, subjectForTpl || 'this item').trim().toLowerCase())
        .filter(Boolean);

      if (renderedActions.includes(lower)) {
        return {
          handled: true,
          data: {
            ...currentData,
            intent: trimmed,
            clarificationNeeded: false,
            outOfVertical: false,
            extractionFailed: false,
          },
        };
      }
    }

    // 4. Deterministic city or 5-digit ZIP input when waiting for locality (0 LLM calls)
    if (currentState === 'LOCALITY_PENDING') {
      const isZipCode = /^\d{5}(-\d{4})?$/.test(trimmed);
      const isShortLocation =
        /^[a-zA-Z0-9\s,.-]{2,40}$/.test(trimmed) && trimmed.split(/\s+/).length <= 3;

      if (isZipCode || isShortLocation) {
        const exactLocality = dbLocalities.find((loc) => loc.toLowerCase() === lower);
        return {
          handled: true,
          data: {
            ...currentData,
            locality: exactLocality || trimmed,
            outOfVertical: false,
            extractionFailed: false,
          },
        };
      }
    }

    return { handled: false, data: currentData };
  }

  private getIstTimestampString(): string {
    return new Date().toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  }

  private isInappropriateMessage(message?: string | null): boolean {
    if (!message) return false;
    const lower = message.toLowerCase();
    const blockedPatterns = [
      /\bnude(s)?\b/i,
      /\bporn\b/i,
      /\bxxx\b/i,
      /\bsex(ual)?\b/i,
      /\bnsfw\b/i,
      /\bexplicit\b/i,
    ];
    return blockedPatterns.some((pattern) => pattern.test(lower));
  }

  private isSimpleGreeting(message?: string | null): boolean {
    if (!message) return true;
    return /^(hi|hello|hey|good\s*(morning|afternoon|evening)|namaste|hola)[\s!.,?]*$/i.test(
      message.trim(),
    );
  }

  private getUnrealisticPropertySizeValue(
    input: string | null | undefined,
    metadata?: VerticalMetadataConfig | null,
  ): number | null {
    const propConfig = metadata?.propertySizeConfig;
    if (propConfig && propConfig.enabled === false) return null;
    if (!input) return null;

    const match = input.trim().match(/^(\d+)\s*bhk$/i);
    if (!match) return null;
    const count = Number(match[1]);
    const maxUnits = typeof propConfig?.maxUnits === 'number' && Number.isFinite(propConfig.maxUnits)
      ? propConfig.maxUnits
      : 10;
    return Number.isFinite(count) && count > maxUnits ? count : null;
  }

  private getPropertySizeOptions(metadata?: VerticalMetadataConfig | null): string[] {
    const configured = metadata?.propertySizeConfig?.options;
    if (Array.isArray(configured) && configured.length > 0) {
      return configured.map((o) => String(o).trim()).filter(Boolean);
    }
    return [...DEFAULT_PROPERTY_SIZE_OPTIONS];
  }

  private async buildSlotSelectionTransition(params: {
    vendorId: string;
    vendorName: string;
    serviceName?: string;
    durationMinutes?: number;
    extractedData: any;
    istTimeStr: string;
  }): Promise<{
    state: string;
    reply: string;
    quickReplies: string[];
    uiComponentType?: string;
    uiPayload?: Stage2SlotOption[];
  }> {
    const {
      vendorId,
      vendorName,
      serviceName,
      durationMinutes = 60,
      extractedData,
      istTimeStr,
    } = params;

    const now = new Date();
    const existingAppointments = await this.appointmentRepository.find({
      where: {
        vendorId,
        startTime: MoreThanOrEqual(now),
      },
      select: {
        startTime: true,
        status: true,
      },
    });

    const slots = this.chatStage2Service.generateAvailableSlots({
      now,
      existingAppointments,
      durationMinutes,
      maxSlots: 6,
    });

    if (slots.length === 0) {
      return {
        state: 'CALLBACK_CAPTURE',
        reply: `All immediate slots for **${vendorName}** are currently full. Please share your name and 10-digit mobile number for a priority callback to schedule a custom time:\n\n*(IST: ${istTimeStr})*`,
        quickReplies: [],
      };
    }

    extractedData.availableSlots = slots;
    const serviceLabel = serviceName ? ` for **${serviceName}**` : '';

    return {
      state: 'SLOT_SELECTION',
      reply: `Great! Choose an available time slot with **${vendorName}**${serviceLabel}:\n\n*(IST: ${istTimeStr})*`,
      quickReplies: slots.map((s) => s.label),
      uiComponentType: 'SLOT_CHIPS',
      uiPayload: slots,
    };
  }

  private buildClarificationActions(
    subject: string,
    metadata?: VerticalMetadataConfig | null,
    suggested?: unknown,
  ): string[] {
    if (Array.isArray(suggested) && suggested.length > 0) {
      return suggested.map((item) => String(item).trim()).filter(Boolean).slice(0, 4);
    }
    const cleanSubject = subject.trim() || 'this item';
    const templates = metadata?.clarificationActionTemplates;
    if (Array.isArray(templates) && templates.length > 0) {
      return templates
        .map((tpl) => tpl.replace(/\{subject\}/gi, cleanSubject).trim())
        .filter(Boolean)
        .slice(0, 4);
    }
    if (Array.isArray(metadata?.canonicalIntents) && metadata.canonicalIntents.length > 0) {
      return [...metadata.canonicalIntents];
    }
    return [...CANONICAL_INTENTS];
  }

  private formatExpansionReply(
    locality: string,
    metadata: VerticalMetadataConfig | null | undefined,
    istTimeStr: string,
  ): string {
    const template = metadata?.expansionReplyTemplate;
    if (template && template.trim().length > 0) {
      return `${template.replace(/\{locality\}/gi, `**${locality}**`)}\n\n*(IST: ${istTimeStr})*`;
    }
    return `Our network is expanding into **${locality}**. Please share your full name and 10-digit mobile phone number so our regional team can coordinate:\n\n*(IST: ${istTimeStr})*`;
  }

  private sanitizeForFallback(input: string, maxLen = 80): string {
    const cleaned = input.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned) {
      return 'your message';
    }
    if (cleaned.length <= maxLen) {
      return cleaned;
    }
    return `${cleaned.slice(0, maxLen).trimEnd()}...`;
  }

  private buildOutOfVerticalReply(
    userInput: string,
    verticalName: string,
    suggestedVerticalName: string | null | undefined,
    istTimeStr: string,
  ): string {
    const safeInput = this.sanitizeForFallback(userInput);

    if (suggestedVerticalName) {
      return `It looks like **"${safeInput}"** falls outside **${verticalName}**. Please close this session and select **${suggestedVerticalName}** from the service dropdown, or choose one of the **${verticalName}** options below:\n\n*(IST: ${istTimeStr})*`;
    }
    return `It looks like **"${safeInput}"** isn't a service covered under **${verticalName}** (or our home/commercial service categories). Please pick one of the **${verticalName}** options below if you need assistance here:\n\n*(IST: ${istTimeStr})*`;
  }

  private async acquireSessionLock(sessionId: string, ttlSeconds = 15): Promise<string | null> {
    const lockKey = `lock:chat:session:${sessionId}`;
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const maxWaitMs = 4000;
    const start = Date.now();

    while (Date.now() - start < maxWaitMs) {
      const acquired = await this.chatCacheService.setIfNotExists(lockKey, token, ttlSeconds);
      if (acquired) return token;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return null;
  }

  private async releaseSessionLock(sessionId: string, token: string | null): Promise<void> {
    if (!token) return;
    const lockKey = `lock:chat:session:${sessionId}`;
    await this.chatCacheService.releaseLock(lockKey, token);
  }

  async createSession(userId: string, rawVerticalSlug: string, tenantId?: string, initialMessage?: string) {
    const verticalSlug = rawVerticalSlug.toLowerCase().trim().replace(/\s+/g, '-');
    const sessionId = `visitor_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const istTimeStr = this.getIstTimestampString();

    await this.messageRepository.save({
      sessionId,
      sender: 'system',
      content: `Session started for vertical: ${verticalSlug}`,
    });

    const [{ businesses, localities: dbLocalities }, vertical] = await Promise.all([
      this.getVerticalVendorsCached(verticalSlug),
      this.getVerticalCached(verticalSlug),
    ]);

    const verticalMeta = vertical?.metadata ?? null;
    const verticalName = vertical?.name || verticalSlug.replace(/-/g, ' ');
    let quickReplies = await this.verticalPromptService.getQuickRepliesForVertical(verticalSlug);

    const cleanedInitialMsg = initialMessage && initialMessage.trim().length > 0 ? initialMessage.trim() : null;
    let extractedData: any = { tenantId };

    let initialState = 'GREETING';
    let initialGreeting = '';
    let uiPayload: any = null;
    let uiComponentType = 'LOCALITY_CHIPS';

    if (cleanedInitialMsg) {
      await this.messageRepository.save({ sessionId, sender: 'visitor', content: cleanedInitialMsg });

      const initialGuard = this.chatGuardService.evaluateTurn({
        rawMessage: cleanedInitialMsg,
        state: 'GREETING',
        collectedData: extractedData,
        invalidAttempts: 0,
        lastPromptMeta: this.buildLastPromptMeta('GREETING', quickReplies),
        verticalSlug,
        verticalName,
        verticalDeterministicTerms: this.getVerticalDeterministicTerms(verticalMeta),
      });

      if (initialGuard.action === 'BLOCK_SECURITY') {
        initialState = 'GREETING';
        initialGreeting = `${initialGuard.message}\n\n*(IST: ${istTimeStr})*`;
      } else if (initialGuard.action === 'BLOCK_NSFW') {
        initialState = 'GREETING';
        quickReplies = initialGuard.reply.quickReplies ?? quickReplies;
        initialGreeting = `${initialGuard.reply.message}\n\n*(IST: ${istTimeStr})*`;
      } else if (
        initialGuard.action === 'POSITIVE_MATCH' &&
        initialGuard.matchedValue === 'REQUEST_CALLBACK'
      ) {
        initialState = 'CALLBACK_CAPTURE';
        quickReplies = [];
        initialGreeting = `Sure! Please share your 10-digit mobile number and our team will call you back shortly:\n\n*(IST: ${istTimeStr})*`;
      } else if (this.isInappropriateMessage(cleanedInitialMsg)) {
        extractedData.outOfVertical = true;
        extractedData.suggestedVerticalName = null;
      } else {
        const deterministic = this.matchDeterministicInput(
          cleanedInitialMsg,
          initialState,
          dbLocalities,
          extractedData,
          verticalMeta,
        );
        // ... keep existing deterministic + deepSeekExtractorService logic ...

        if (deterministic.handled) {
          this.logger.debug(`[LLM Skipped] Deterministic initial message: "${cleanedInitialMsg}"`);
          extractedData = deterministic.data;
        } else {
          extractedData = await this.deepSeekExtractorService.extractEntities(
            verticalSlug,
            cleanedInitialMsg,
            dbLocalities,
            initialState,
            extractedData,
            sessionId,
          );

          if (
            !extractedData.extractionFailed &&
            !extractedData.outOfVertical &&
            !extractedData.intent &&
            !extractedData.clarificationNeeded &&
            !this.isSimpleGreeting(cleanedInitialMsg) &&
            this.getUnrealisticPropertySizeValue(cleanedInitialMsg, verticalMeta) === null
          ) {
            extractedData.outOfVertical = true;
            extractedData.suggestedVerticalName = null;
          }
        }
        // Snippet 1: Initial urgency capture (after entity/deterministic extraction)
        if (this.chatGuardService.detectUrgentIntent(cleanedInitialMsg)) {
          extractedData = {
            ...extractedData,
            isUrgent: true,
          };
        }
      }
    }

    const clarificationSubject =
      extractedData.subject ||
      (extractedData.clarificationNeeded && cleanedInitialMsg ? cleanedInitialMsg : null);
    const unrealisticBhk = this.getUnrealisticPropertySizeValue(
      clarificationSubject || cleanedInitialMsg,
      verticalMeta,
    );

    if (extractedData.extractionFailed) {
      initialState = 'GREETING';
      initialGreeting = `I'm experiencing a brief connection hiccup while processing **"${cleanedInitialMsg}"**. Please pick one of the **${verticalName}** options below or try again in a moment:\n\n*(IST: ${istTimeStr})*`;
    } else if (extractedData.outOfVertical) {
      initialState = 'GREETING';
      initialGreeting = this.buildOutOfVerticalReply(
        cleanedInitialMsg || 'your message',
        verticalName,
        extractedData.suggestedVerticalName,
        istTimeStr,
      );
    } else if (extractedData.intent && extractedData.locality) {
      const matchingBusinesses = await this.getMatchingVendorsForLocality(
        verticalSlug,
        extractedData.locality as string,
        businesses,
      );

      if (matchingBusinesses.length > 0) {
        uiPayload = matchingBusinesses;
        uiComponentType = 'VENDOR_CARDS';
        initialState = 'VENDOR_SELECTION';
        quickReplies = [];
        initialGreeting = `I found verified providers for **${extractedData.intent}** in **${extractedData.locality}**. Select a provider below or share your contact details:\n\n*(IST: ${istTimeStr})*`;
      } else {
        initialState = 'CONTACT_PENDING';
        uiComponentType = 'CONTACT_PENDING';
        quickReplies = [];
        initialGreeting = this.formatExpansionReply(
          extractedData.locality as string,
          verticalMeta,
          istTimeStr,
        );
      }
    } else if (extractedData.intent) {
      initialState = 'LOCALITY_PENDING';
      quickReplies = [];
      initialGreeting = `Understood (**${extractedData.intent}**). Please enter your city or ZIP code where service is required:\n\n*(IST: ${istTimeStr})*`;
    } else if (unrealisticBhk !== null) {
      extractedData.subject = null;
      extractedData.clarificationNeeded = true;
      initialState = 'INTENT_CLARIFICATION';
      quickReplies = this.getPropertySizeOptions(verticalMeta);
      initialGreeting = `**${unrealisticBhk}BHK** doesn't look like a standard residential layout—did you mean a standard home size like **1BHK–4BHK**, or are you looking for commercial / large-property service?\n\n*(IST: ${istTimeStr})*`;
    } else if (extractedData.clarificationNeeded && clarificationSubject) {
      extractedData.subject = clarificationSubject;
      initialState = 'INTENT_CLARIFICATION';
      quickReplies = this.buildClarificationActions(
        clarificationSubject,
        verticalMeta,
        extractedData.suggestedActions,
      );
      initialGreeting = `Got it—you mentioned **${clarificationSubject}**. What would you like me to help you with regarding **${clarificationSubject}**—are you looking to purchase/install it, get repair or servicing help, or request a quote?\n\n*(IST: ${istTimeStr})*`;
    } else {
      initialState = 'GREETING';
      initialGreeting = `Hello! I'm your assistant for **${verticalName}**. How can we assist you today?\n\n*(IST: ${istTimeStr})*`;
    }

    const initialLead = this.leadRepository.create({
      sessionId,
      verticalSlug,
      status: LeadStatus.NEW,
      source: 'Public Discovery Marketplace',
      firstName: 'Pending',
      lastName: '',
      phone: '',
      metadata: { state: initialState, extractedData, uiComponentType, uiPayload, quickReplies },
    });
    await this.leadRepository.save(initialLead);

    await this.messageRepository.save({
      sessionId,
      sender: 'assistant',
      content: initialGreeting,
      extractedData,
    });

    return {
      sessionId,
      verticalSlug,
      initialMessage: initialGreeting,
      userInitialMessage: cleanedInitialMsg,
      metadata: { state: initialState, quickReplies, uiComponentType, uiPayload },
    };
  }

  async processMessage(sessionId: string, userMessage: string) {
    const istTimeStr = this.getIstTimestampString();
    const lockToken = await this.acquireSessionLock(sessionId);
    if (!lockToken) {
      return {
        sessionId,
        reply: `We are still processing your previous message. Please wait a moment and try again.\n\n*(IST: ${istTimeStr})*`,
        metadata: { state: 'BUSY', extractedData: {} },
      };
    }

    try {
      const lead = await this.leadRepository.findOne({ where: { sessionId } });
      if (!lead) throw new Error(`Session ${sessionId} not found`);

      const metadata = lead.metadata || {};
      let extractedData = metadata.extractedData || {};
      let currentState: string = metadata.state || 'DISCOVERY';
      let invalidAttempts: number = Number(metadata.invalidAttempts || 0);

      const [{ businesses, localities: dbLocalities }, vertical] = await Promise.all([
        this.getVerticalVendorsCached(lead.verticalSlug),
        this.getVerticalCached(lead.verticalSlug),
      ]);
      const verticalMeta = vertical?.metadata ?? null;
      const verticalName = vertical?.name || lead.verticalSlug.replace(/-/g, ' ');

      const effectiveGuardState: ChatState =
        lead.status === LeadStatus.QUALIFIED
          ? 'COMPLETED'
          : this.toGuardState(currentState);

      const lastPromptMeta: LastPromptMeta =
        metadata.lastPromptMeta ||
        this.buildLastPromptMeta(currentState, metadata.quickReplies, metadata.uiPayload);

      // ------------------------------------------------------------------
      // TOPIC 1: 4-Layer Per-Turn Guardrails (Layers 1–3 at 0 LLM tokens)
      // ------------------------------------------------------------------

      if (!extractedData.isUrgent && this.chatGuardService.detectUrgentIntent(userMessage)) {
        extractedData = {
          ...extractedData,
          isUrgent: true,
        };
      }

      const guardDecision = this.chatGuardService.evaluateTurn({
        rawMessage: userMessage,
        state: effectiveGuardState,
        collectedData: extractedData as CollectedData,
        invalidAttempts,
        lastPromptMeta,
        verticalSlug: lead.verticalSlug,
        verticalName,
        verticalDeterministicTerms: this.getVerticalDeterministicTerms(verticalMeta),
      });

      if (guardDecision.action === 'BLOCK_SECURITY') {
        const quickReplies = metadata.quickReplies ?? [];
        const reply = `${guardDecision.message}\n\n*(IST: ${istTimeStr})*`;
        await this.messageRepository.save({ sessionId, sender: 'visitor', content: userMessage });
        await this.messageRepository.save({ sessionId, sender: 'assistant', content: reply });
        return {
          sessionId,
          reply,
          metadata: {
            ...metadata,
            state: currentState,
            extractedData,
            quickReplies,
          },
        };
      }

      await this.messageRepository.save({ sessionId, sender: 'visitor', content: userMessage });

      if (guardDecision.action === 'BLOCK_TERMINAL') {
        const reply = `${guardDecision.reply.message}\n\n*(IST: ${istTimeStr})*`;
        await this.messageRepository.save({ sessionId, sender: 'assistant', content: reply });
        return {
          sessionId,
          reply,
          metadata: {
            state: currentState,
            extractedData,
            quickReplies: guardDecision.reply.quickReplies ?? ['Start New Booking'],
          },
        };
      }

      if (guardDecision.action === 'BLOCK_NSFW') {
        const quickReplies = guardDecision.reply.quickReplies ?? metadata.quickReplies ?? [];
        const reply = `${guardDecision.reply.message}\n\n*(IST: ${istTimeStr})*`;
        await this.messageRepository.save({ sessionId, sender: 'assistant', content: reply });
        return {
          sessionId,
          reply,
          metadata: { ...metadata, state: currentState, extractedData, quickReplies },
        };
      }

      if (guardDecision.action === 'NAV_RESET') {
        const rootQuickReplies =
          await this.verticalPromptService.getQuickRepliesForVertical(lead.verticalSlug);
        currentState = 'GREETING';
        extractedData = { tenantId: extractedData.tenantId };
        invalidAttempts = 0;
        const reply = `No problem—let's start fresh for **${verticalName}**. How can we assist you today?\n\n*(IST: ${istTimeStr})*`;
        lead.metadata = {
          state: currentState,
          extractedData,
          quickReplies: rootQuickReplies,
          invalidAttempts,
          lastPromptMeta: this.buildLastPromptMeta(currentState, rootQuickReplies),
        };
        await this.leadRepository.save(lead);
        await this.messageRepository.save({ sessionId, sender: 'assistant', content: reply });
        return {
          sessionId,
          reply,
          metadata: { state: currentState, extractedData, quickReplies: rootQuickReplies },
        };
      }

      if (guardDecision.action === 'NAV_BACKTRACK') {

        const prevExtracted = { ...extractedData } as Record<string, unknown>;
        const prevVendorName = String(
          prevExtracted.selectedVendorName || prevExtracted.selectedBusinessName || '',
        ).trim();
        const hadPriorVendor = Boolean(
          prevVendorName || prevExtracted.selectedVendorId,
        );
        const hadPriorServiceOrSlot = Boolean(
          prevExtracted.selectedService ||
          prevExtracted.selectedServiceId ||
          prevExtracted.selectedSlot,
        );

        currentState = this.fromBacktrackTarget(guardDecision.targetState);
        if (guardDecision.reply?.clearCollectedData) {
          extractedData = {};
        }
        if (guardDecision.reply?.updatedCollectedData) {
          extractedData = {
            ...extractedData,
            ...guardDecision.reply.updatedCollectedData,
          };
        }

        const incomingPin = String(
          extractedData.postalCode || extractedData.locality || '',
        ).trim();
        const isPinOverride =
          guardDecision.targetState === 'LOCALITY_PENDING' &&
          /^\d{6}$/.test(incomingPin);

        if (guardDecision.targetState === 'LOCALITY_PENDING') {

          if (isPinOverride) {
            extractedData.locality = incomingPin;
            extractedData.postalCode = incomingPin;
          } else {
            delete extractedData.locality;
            delete extractedData.postalCode;
          }
          delete extractedData.selectedVendorId;
          delete extractedData.selectedVendorName;
          delete extractedData.availableServices;
          delete extractedData.selectedService;
          delete extractedData.selectedServiceId;
          delete extractedData.selectedServiceName;
          delete extractedData.availableSlots;
          delete extractedData.selectedSlot;
        } else if (guardDecision.targetState === 'VENDOR_SELECTION') {
          delete extractedData.selectedVendorId;
          delete extractedData.selectedVendorName;
          delete extractedData.availableServices;
          delete extractedData.selectedService;
          delete extractedData.selectedServiceId;
          delete extractedData.selectedServiceName;
          delete extractedData.availableSlots;
          delete extractedData.selectedSlot;

          const activePostal = String(extractedData.postalCode || '').trim();
          const activeLocality = String(
            extractedData.locality || extractedData.resolvedCity || '',
          ).trim();

          let matchingLocalities: any[] = [];
          if (activePostal || activeLocality) {
            try {
              const allLocalities = await this.localityRepository.find({
                where: { isActive: true } as any,
              });
              const normalizedLocality = activeLocality.toLowerCase();

              matchingLocalities = allLocalities.filter((loc: any) => {
                const pins: string[] = Array.isArray(loc.postalCodes)
                  ? loc.postalCodes.map((p: any) => String(p).trim())
                  : [];
                const aliases: string[] = Array.isArray(loc.aliases)
                  ? loc.aliases.map((a: any) => String(a).trim().toLowerCase())
                  : [];
                const name = String(loc.name || '').trim().toLowerCase();

                const pinMatch = Boolean(activePostal && pins.includes(activePostal));
                const nameMatch = Boolean(
                  normalizedLocality &&
                  (name === normalizedLocality ||
                    name.includes(normalizedLocality) ||
                    aliases.some(
                      (a) =>
                        a === normalizedLocality ||
                        a.includes(normalizedLocality),
                    )),
                );
                return pinMatch || nameMatch;
              });
            } catch {
              matchingLocalities = [];
            }
          }

          const allowedLocalityIds = new Set<string>(
            matchingLocalities.map((loc: any) => String(loc.id)),
          );
          const allowedLocalityNames = new Set<string>(
            [
              activeLocality,
              ...matchingLocalities.map((loc: any) => String(loc.name || '')),
              ...matchingLocalities.flatMap((loc: any) =>
                Array.isArray(loc.aliases) ? loc.aliases : [],
              ),
            ]
              .map((v) => String(v || '').trim().toLowerCase())
              .filter(Boolean),
          );
          const allowedPostalCodes = new Set<string>(
            [
              activePostal,
              ...matchingLocalities.flatMap((loc: any) =>
                Array.isArray(loc.postalCodes)
                  ? loc.postalCodes.map((p: any) => String(p).trim())
                  : [],
              ),
            ].filter(Boolean),
          );

          const cachedCards =
            Array.isArray(metadata.uiPayload) && metadata.uiPayload.length > 0
              ? metadata.uiPayload
              : Array.isArray(metadata.lastPromptMeta?.uiPayload) &&
                metadata.lastPromptMeta.uiPayload.length > 0
                ? metadata.lastPromptMeta.uiPayload
                : [];

          const candidateVendors =
            typeof businesses !== 'undefined' &&
              Array.isArray(businesses) &&
              businesses.length > 0
              ? businesses
              : cachedCards.length > 0
                ? cachedCards
                : await this.businessRepository.find({
                  where: { isActive: true } as any,
                  take: 25,
                });

          const hasLocationScope =
            allowedPostalCodes.size > 0 ||
            allowedLocalityIds.size > 0 ||
            allowedLocalityNames.size > 0;

          const filteredCards = candidateVendors.filter((vendor: any) => {
            if (!hasLocationScope) return true;

            const vendorPin = String(
              vendor?.postalCode || vendor?.pincode || '',
            ).trim();
            const vendorLocalityId = String(vendor?.localityId || '').trim();
            const vendorLocality = String(
              vendor?.locality || vendor?.city || '',
            )
              .trim()
              .toLowerCase();

            if (vendorPin && allowedPostalCodes.has(vendorPin)) {
              return true;
            }
            if (vendorLocalityId && allowedLocalityIds.has(vendorLocalityId)) {
              return true;
            }
            if (vendorLocality && allowedLocalityNames.size > 0) {
              return Array.from(allowedLocalityNames).some(
                (loc) =>
                  vendorLocality === loc ||
                  vendorLocality.includes(loc) ||
                  loc.includes(vendorLocality),
              );
            }
            return false;
          });

          const seen = new Set<string>();
          const finalVendorCards = filteredCards.filter((vendor: any) => {
            const key = String(vendor?.id ?? vendor?.name ?? '').toLowerCase();
            if (!key || seen.has(key)) return false;
            seen.add(key);
            return true;
          });

          const replyText =
            finalVendorCards.length > 0
              ? guardDecision.reply.message ||
              'Sure—please select another provider from the list for your location:'
              : 'No other verified providers were found for your current location. You can enter a different city or 6-digit PIN code to search again:';

          const reply = `${replyText}\n\n*(IST: ${istTimeStr})*`;

          lead.metadata = {
            state: 'VENDOR_SELECTION',
            extractedData,
            uiComponentType: 'VENDOR_CARDS',
            uiPayload: finalVendorCards,
            quickReplies: [],
            invalidAttempts: 0,
            lastPromptMeta: this.buildLastPromptMeta(
              'VENDOR_SELECTION',
              [],
              finalVendorCards,
            ),
          };
          await this.leadRepository.save(lead);
          await this.messageRepository.save({
            sessionId,
            sender: 'assistant',
            content: reply,
          });
          return {
            sessionId,
            reply,
            metadata: {
              state: 'VENDOR_SELECTION',
              extractedData,
              uiComponentType: 'VENDOR_CARDS',
              uiPayload: finalVendorCards,
              quickReplies: [],
            },
          };
        } else if (guardDecision.targetState === 'BUSINESS_SERVICE_SELECTION') {
          // Preserve location + selectedVendorId/Name; clear service & slot downstream state
          delete extractedData.selectedService;
          delete extractedData.selectedServiceId;
          delete extractedData.selectedServiceName;
          delete extractedData.availableSlots;
          delete extractedData.selectedSlot;
          delete extractedData.awaitingContactDetails;

          const activeVendorId =
            extractedData.selectedVendorId ?? extractedData.vendorId ?? undefined;
          const packages = await this.resolveVendorPackages(activeVendorId, extractedData);
          const cleanPackages = this.dedupeLabels(packages);

          if (activeVendorId && cleanPackages.length > 0) {
            extractedData.vendorPackagesById = {
              ...(extractedData.vendorPackagesById &&
                typeof extractedData.vendorPackagesById === 'object'
                ? extractedData.vendorPackagesById
                : {}),
              [String(activeVendorId)]: cleanPackages,
            };
          }

          extractedData.availableServices = cleanPackages;
          const vendorName = extractedData.selectedVendorName || 'your selected provider';
          const reply = `Sure, let us update that step. Here are the available service packages for ${vendorName}:\n\n*(IST: ${istTimeStr})*`;
          const lastPromptMeta = this.buildLastPromptMeta(
            'BUSINESS_SERVICE_SELECTION',
            cleanPackages,
            cleanPackages,
          );

          lead.metadata = {
            state: 'BUSINESS_SERVICE_SELECTION',
            extractedData,
            uiComponentType: 'QUICK_REPLIES',
            uiPayload: cleanPackages,
            quickReplies: cleanPackages,
            invalidAttempts: 0,
            lastPromptMeta,
          };

          await this.leadRepository.save(lead);
          await this.messageRepository.save({ sessionId, sender: 'assistant', content: reply });

          return {
            sessionId,
            reply,
            metadata: {
              state: 'BUSINESS_SERVICE_SELECTION',
              extractedData,
              uiComponentType: 'QUICK_REPLIES',
              uiPayload: cleanPackages,
              quickReplies: cleanPackages,
              lastPromptMeta,
            },
          };
        }

        invalidAttempts = 0;

        if (isPinOverride) {
          const transition = await this.resolveStage1Transition({
            verticalSlug: lead.verticalSlug,
            verticalMeta,
            businesses,
            extractedData,
            istTimeStr,
          });

          const switchPrefix = this.buildGracefulSwitchPrefix({
            kind: 'pin',
            nextValue: incomingPin,
            hadPriorVendor,
            hadPriorServiceOrSlot,
          });

          currentState = transition.state;
          const reply = `${switchPrefix}${transition.reply}`;

          const nextQuickReplies = transition.quickReplies ?? [];

          lead.metadata = {
            state: currentState,
            extractedData,
            uiComponentType: transition.uiComponentType ?? undefined,
            uiPayload: transition.uiPayload ?? undefined,
            quickReplies: nextQuickReplies,
            invalidAttempts,
            lastPromptMeta: this.buildLastPromptMeta(
              currentState,
              nextQuickReplies,
              transition.uiPayload,
            ),
          };
          await this.leadRepository.save(lead);
          await this.messageRepository.save({
            sessionId,
            sender: 'assistant',
            content: reply,
            extractedData,
          });
          return {
            sessionId,
            reply,
            metadata: {
              state: currentState,
              extractedData,
              uiComponentType: transition.uiComponentType ?? undefined,
              uiPayload: transition.uiPayload ?? undefined,
              quickReplies: nextQuickReplies,
            },
          };
        }

        const promptMap: Record<string, string> = {
          LOCALITY_PENDING: 'Sure—please enter your updated city, area, or PIN code:',
          VENDOR_SELECTION: 'Sure—please select another provider from the list:',
          SERVICE_SELECTION: 'Sure—please choose your preferred service package:',
          SLOT_SELECTION: 'Sure—please select a new time slot:',
          CONTACT_PENDING: 'Sure—please share your updated name and 10-digit mobile number:',
        };
        const reply = `${promptMap[currentState] ?? guardDecision.reply.message}\n\n*(IST: ${istTimeStr})*`;
        const nextQuickReplies: string[] = [];
        lead.metadata = {
          state: currentState,
          extractedData,
          uiComponentType: undefined,
          uiPayload: undefined,
          quickReplies: nextQuickReplies,
          invalidAttempts,
          lastPromptMeta: this.buildLastPromptMeta(currentState, nextQuickReplies),
        };
        await this.leadRepository.save(lead);
        await this.messageRepository.save({ sessionId, sender: 'assistant', content: reply });
        return {
          sessionId,
          reply,
          metadata: { state: currentState, extractedData, quickReplies: nextQuickReplies },
        };
      }

      if (
        guardDecision.action === 'POSITIVE_MATCH' &&
        guardDecision.matchedValue === 'REQUEST_CALLBACK'
      ) {
        currentState = 'CALLBACK_CAPTURE';
        invalidAttempts = 0;
        const reply = `Sure! Please share your 10-digit mobile number and our team will call you back shortly:\n\n*(IST: ${istTimeStr})*`;
        lead.metadata = {
          state: currentState,
          extractedData,
          quickReplies: [],
          invalidAttempts,
          lastPromptMeta: this.buildLastPromptMeta(currentState, []),
        };
        await this.leadRepository.save(lead);
        await this.messageRepository.save({ sessionId, sender: 'assistant', content: reply });
        return {
          sessionId,
          reply,
          metadata: { state: currentState, extractedData, quickReplies: [] },
        };
      }

      if (guardDecision.action === 'REJECT_GIBBERISH') {
        invalidAttempts += 1;
        const quickReplies = guardDecision.reply.quickReplies ?? metadata.quickReplies ?? [];
        const reply = `${guardDecision.reply.message}\n\n*(IST: ${istTimeStr})*`;
        lead.metadata = {
          ...metadata,
          state: currentState,
          extractedData,
          quickReplies,
          invalidAttempts,
          lastPromptMeta,
        };
        await this.leadRepository.save(lead);
        await this.messageRepository.save({ sessionId, sender: 'assistant', content: reply });
        return {
          sessionId,
          reply,
          metadata: {
            state: currentState,
            extractedData,
            quickReplies,
            invalidAttempts,
          },
        };
      }

      // Valid turn proceeding into funnel -> reset invalidAttempts
      invalidAttempts = 0;

      let assistantReply = '';

      const phoneRegex = /\d{10}/;
      const phoneMatch = userMessage.match(phoneRegex);

      if (phoneMatch) {
        lead.phone = phoneMatch[0];
        const namePart = userMessage.replace(phoneMatch[0], '').replace(/[,]/g, '').trim();
        if (namePart) lead.firstName = namePart;

        lead.status = LeadStatus.QUALIFIED;
        currentState = 'COMPLETED';

        const displayName =
          lead.firstName && lead.firstName.trim().toLowerCase() !== 'pending'
            ? lead.firstName.trim()
            : 'Customer';

        const rawPrice = extractedData.selectedServicePrice;
        const priceSuffix = rawPrice != null ? ` (₹${rawPrice})` : '';
        const serviceText = extractedData.selectedService
          ? ` — **${extractedData.selectedService}${priceSuffix}**`
          : '';
        const providerText = extractedData.selectedVendorName
          ? ` with **${extractedData.selectedVendorName}**`
          : '';

        const rawSlot = extractedData.selectedSlot;
        const slotLabel =
          typeof rawSlot === 'string'
            ? rawSlot
            : rawSlot && typeof rawSlot === 'object'
              ? rawSlot.label || rawSlot.slot || rawSlot.time || rawSlot.startTime || ''
              : '';
        const slotText = slotLabel ? ` for **${slotLabel}**` : '';

        assistantReply = `Thank you, **${displayName}**! Your inquiry regarding *${extractedData.intent || 'Service Request'}*${serviceText}${providerText}${slotText} in **${extractedData.locality || 'your area'}** has been successfully registered. Our regional specialist will call you at ${lead.phone} shortly.\n\n*(IST: ${istTimeStr})*`;

        lead.metadata = {
          state: currentState,
          extractedData,
          quickReplies: [],
          invalidAttempts: 0,
          lastPromptMeta: this.buildLastPromptMeta(currentState, []),
        };
        await this.leadRepository.save(lead);

        try {
          await this.queueService.dispatchQualifiedLead(lead.id, {
            leadId: lead.id,
            phone: lead.phone,
            intent: extractedData.intent || 'General Service',
            locality: extractedData.locality || 'Not specified',
            verticalSlug: lead.verticalSlug,
            firstName: lead.firstName,
            selectedService: extractedData.selectedService,
            selectedSlot: slotLabel || undefined,
            selectedVendorId: extractedData.selectedVendorId,
            selectedVendorName: extractedData.selectedVendorName,
          });
        } catch (queueError) {
          this.logger.error(`Failed to enqueue lead dispatch job for Lead ID: ${lead.id}`, queueError);
        }

        await this.messageRepository.save({ sessionId, sender: 'assistant', content: assistantReply });
        return { sessionId, reply: assistantReply, metadata: { state: currentState, extractedData, quickReplies: [] } };
      }

      const previousSubject = extractedData.subject;

      if (this.isInappropriateMessage(userMessage)) {
        extractedData = {
          ...extractedData,
          outOfVertical: true,
          suggestedVerticalName: null,
          extractionFailed: false,
        };
      } else {
        const deterministic = this.matchDeterministicInput(
          userMessage,
          currentState,
          dbLocalities,
          extractedData,
          verticalMeta,
        );

        if (deterministic.handled) {
          this.logger.debug(`[LLM Skipped] Deterministic turn in state=${currentState} for "${userMessage.trim()}"`);
          extractedData = deterministic.data;
        } else {
          extractedData = await this.deepSeekExtractorService.extractEntities(
            lead.verticalSlug,
            userMessage,
            dbLocalities,
            currentState,
            extractedData,
            sessionId,
          );
          if (!extractedData.subject && previousSubject && !extractedData.outOfVertical) {
            extractedData.subject = previousSubject;
          }
        }
      }

      let activeQuickReplies: string[] = [];

      const trimmedMessage = userMessage.trim();
      const isSixDigitPin = /^\d{6}$/.test(trimmedMessage);
      const currentLocationValue = String(
        extractedData.locality || extractedData.postalCode || '',
      ).trim();

      if (
        currentState !== 'LOCALITY_PENDING' &&
        isSixDigitPin &&
        trimmedMessage !== currentLocationValue
      ) {
        delete extractedData.subLocality;
        delete extractedData.resolvedCity;
        delete extractedData.postalCode;
        delete extractedData.selectedVendorId;
        delete extractedData.selectedVendorName;
        delete extractedData.availableServices;
        delete extractedData.selectedServiceId;
        delete extractedData.selectedServiceName;
        delete extractedData.availableSlots;
        delete extractedData.selectedSlot;
        extractedData.locality = trimmedMessage;

        const transition = await this.resolveStage1Transition({
          verticalSlug: lead.verticalSlug,
          verticalMeta,
          businesses,
          extractedData,
          istTimeStr,
        });

        currentState = transition.state;
        assistantReply = transition.reply;
        activeQuickReplies = transition.quickReplies ?? [];

        lead.metadata = {
          state: currentState,
          extractedData,
          uiComponentType: transition.uiComponentType ?? undefined,
          uiPayload: transition.uiPayload ?? undefined,
          quickReplies: activeQuickReplies,
          invalidAttempts: 0,
          lastPromptMeta: this.buildLastPromptMeta(
            currentState,
            activeQuickReplies,
            transition.uiPayload,
          ),
        };

        await this.leadRepository.save(lead);
        await this.messageRepository.save({
          sessionId,
          sender: 'assistant',
          content: assistantReply,
          extractedData,
        });

        return {
          sessionId,
          reply: assistantReply,
          metadata: {
            state: currentState,
            extractedData,
            uiComponentType: transition.uiComponentType ?? undefined,
            uiPayload: transition.uiPayload ?? undefined,
            quickReplies: activeQuickReplies,
          },
        };
      }

      // ... all guardDecision blocks finished above ...

      const isPackageListQuestion =
        /\b(where|show|list|view|see|get)\b.*\b(package|packages|service|services|options|menu)\b/i.test(
          String(userMessage || ''),
        );

      if (currentState === 'BUSINESS_SERVICE_SELECTION' && isPackageListQuestion) {
        const activeVendorId =
          extractedData.selectedVendorId ?? extractedData.vendorId ?? undefined;
        const packages = await this.resolveVendorPackages(activeVendorId, extractedData);
        const cleanPackages = this.dedupeLabels(packages);

        if (cleanPackages.length > 0) {
          if (activeVendorId) {
            extractedData.vendorPackagesById = {
              ...(extractedData.vendorPackagesById &&
                typeof extractedData.vendorPackagesById === 'object'
                ? extractedData.vendorPackagesById
                : {}),
              [String(activeVendorId)]: cleanPackages,
            };
          }

          extractedData.availableServices = cleanPackages;
          const vendorName = extractedData.selectedVendorName || 'your selected provider';
          const reply = `Here are the available service packages for ${vendorName}:\n\n*(IST: ${istTimeStr})*`;
          const lastPromptMeta = this.buildLastPromptMeta(
            'BUSINESS_SERVICE_SELECTION',
            cleanPackages,
            cleanPackages,
          );

          lead.metadata = {
            state: 'BUSINESS_SERVICE_SELECTION',
            extractedData,
            uiComponentType: 'QUICK_REPLIES',
            uiPayload: cleanPackages,
            quickReplies: cleanPackages,
            invalidAttempts: 0,
            lastPromptMeta,
          };

          await this.leadRepository.save(lead);
          await this.messageRepository.save({ sessionId, sender: 'assistant', content: reply });

          return {
            sessionId,
            reply,
            metadata: {
              state: 'BUSINESS_SERVICE_SELECTION',
              extractedData,
              uiComponentType: 'QUICK_REPLIES',
              uiPayload: cleanPackages,
              quickReplies: cleanPackages,
              lastPromptMeta,
            },
          };
        }
      }

      switch (currentState) {
        case 'DISCOVERY':
        case 'GREETING': {
          if (extractedData.extractionFailed) {
            currentState = 'GREETING';
            activeQuickReplies = await this.verticalPromptService.getQuickRepliesForVertical(lead.verticalSlug);
            assistantReply = `I'm experiencing a brief connection hiccup while processing **"${userMessage.trim()}"**. Please pick one of the **${verticalName}** options below or try again in a moment:\n\n*(IST: ${istTimeStr})*`;
            break;
          }

          if (
            extractedData.outOfVertical ||
            (!extractedData.intent &&
              !extractedData.clarificationNeeded &&
              !this.isSimpleGreeting(userMessage) &&
              this.getUnrealisticPropertySizeValue(userMessage, verticalMeta) === null)
          ) {
            currentState = 'GREETING';
            activeQuickReplies = await this.verticalPromptService.getQuickRepliesForVertical(lead.verticalSlug);
            assistantReply = this.buildOutOfVerticalReply(
              userMessage.trim(),
              verticalName,
              extractedData.suggestedVerticalName,
              istTimeStr,
            );
            break;
          }

          const clarificationSubject =
            extractedData.subject || (extractedData.clarificationNeeded ? userMessage.trim() : null);
          const unrealisticBhk = this.getUnrealisticPropertySizeValue(
            clarificationSubject || userMessage,
            verticalMeta,
          );

          if (extractedData.intent && extractedData.locality) {
            const matchingBusinesses = await this.getMatchingVendorsForLocality(
              lead.verticalSlug,
              extractedData.locality as string,
              businesses,
            );

            if (matchingBusinesses.length > 0) {
              const uiPayload = matchingBusinesses;

              currentState = 'VENDOR_SELECTION';
              assistantReply = `I found verified providers for **${extractedData.intent}** in **${extractedData.locality}**. Select a provider below or share your contact details:\n\n*(IST: ${istTimeStr})*`;

              lead.metadata = {
                state: currentState,
                extractedData,
                uiComponentType: 'VENDOR_CARDS',
                uiPayload,
                quickReplies: [],
                invalidAttempts: 0,
                lastPromptMeta: this.buildLastPromptMeta(currentState, [], uiPayload),
              };
              await this.leadRepository.save(lead);
              await this.messageRepository.save({ sessionId, sender: 'assistant', content: assistantReply, extractedData });

              return {
                sessionId,
                reply: assistantReply,
                metadata: { state: currentState, extractedData, uiComponentType: 'VENDOR_CARDS', uiPayload, quickReplies: [] },
              };
            }
          }

          if (extractedData.intent) {
            currentState = 'LOCALITY_PENDING';
            activeQuickReplies = [];
            assistantReply = `Understood (**${extractedData.intent}**). Please enter your city or ZIP code where service is required:\n\n*(IST: ${istTimeStr})*`;
            break;
          }

          if (unrealisticBhk !== null) {
            extractedData.subject = null;
            extractedData.clarificationNeeded = true;
            currentState = 'INTENT_CLARIFICATION';
            activeQuickReplies = this.getPropertySizeOptions(verticalMeta);
            assistantReply = `**${unrealisticBhk}BHK** doesn't look like a standard residential layout—did you mean a standard home size like **1BHK–4BHK**, or are you looking for commercial / large-property service?\n\n*(IST: ${istTimeStr})*`;
            break;
          }

          if (extractedData.clarificationNeeded && clarificationSubject) {
            extractedData.subject = clarificationSubject;
            currentState = 'INTENT_CLARIFICATION';
            activeQuickReplies = this.buildClarificationActions(
              clarificationSubject,
              verticalMeta,
              extractedData.suggestedActions,
            );
            assistantReply = `Got it—you mentioned **${clarificationSubject}**. What would you like me to help you with regarding **${clarificationSubject}**—are you looking to purchase/install it, get repair/servicing help, or request a quote?\n\n*(IST: ${istTimeStr})*`;
            break;
          }

          currentState = 'GREETING';
          activeQuickReplies = await this.verticalPromptService.getQuickRepliesForVertical(lead.verticalSlug);
          assistantReply = `Could you share a bit more detail on what service you need today?\n\n*(IST: ${istTimeStr})*`;
          break;
        }

        case 'INTENT_CLARIFICATION': {
          if (extractedData.extractionFailed) {
            currentState = 'GREETING';
            activeQuickReplies = await this.verticalPromptService.getQuickRepliesForVertical(lead.verticalSlug);
            assistantReply = `I'm experiencing a brief connection hiccup while processing **"${userMessage.trim()}"**. Please pick one of the **${verticalName}** options below or try again in a moment:\n\n*(IST: ${istTimeStr})*`;
            break;
          }

          if (extractedData.outOfVertical) {
            currentState = 'GREETING';
            activeQuickReplies = await this.verticalPromptService.getQuickRepliesForVertical(lead.verticalSlug);
            assistantReply = this.buildOutOfVerticalReply(
              userMessage.trim(),
              verticalName,
              extractedData.suggestedVerticalName,
              istTimeStr,
            );
            break;
          }

          const unrealisticBhk = this.getUnrealisticPropertySizeValue(userMessage, verticalMeta);
          if (unrealisticBhk !== null) {
            extractedData.subject = null;
            currentState = 'INTENT_CLARIFICATION';
            activeQuickReplies = this.getPropertySizeOptions(verticalMeta);
            assistantReply = `**${unrealisticBhk}BHK** doesn't look like a standard residential layout—please pick **1BHK–4BHK** or **Commercial / Large Property**:\n\n*(IST: ${istTimeStr})*`;
            break;
          }

          if (!extractedData.intent) {
            const updatedSubject = extractedData.subject || userMessage.trim();
            extractedData.subject = updatedSubject;
            extractedData.clarificationNeeded = true;
            currentState = 'INTENT_CLARIFICATION';
            activeQuickReplies = this.buildClarificationActions(
              updatedSubject,
              verticalMeta,
              extractedData.suggestedActions,
            );
            assistantReply = `Got it—**${updatedSubject}**. What service do you need for **${updatedSubject}**?\n\n*(IST: ${istTimeStr})*`;
            break;
          }

          const subject = extractedData.subject || previousSubject || '';
          const actionChoice = extractedData.intent;
          const combinedIntent =
            subject && !actionChoice.toLowerCase().includes(subject.toLowerCase())
              ? `${subject} - ${actionChoice}`
              : actionChoice;

          extractedData.intent = combinedIntent;
          extractedData.clarificationNeeded = false;

          if (extractedData.locality) {
            const matchingBusinesses = await this.getMatchingVendorsForLocality(
              lead.verticalSlug,
              extractedData.locality as string,
              businesses,
            );
            if (matchingBusinesses.length > 0) {
              const uiPayload = matchingBusinesses;
              currentState = 'VENDOR_SELECTION';
              assistantReply = `Got it (**${combinedIntent}**). I found verified providers in **${extractedData.locality}**. Select a provider below:\n\n*(IST: ${istTimeStr})*`;
              lead.metadata = {
                state: currentState,
                extractedData,
                uiComponentType: 'VENDOR_CARDS',
                uiPayload,
                quickReplies: [],
                invalidAttempts: 0,
                lastPromptMeta: this.buildLastPromptMeta(currentState, [], uiPayload),
              };
              await this.leadRepository.save(lead);
              await this.messageRepository.save({ sessionId, sender: 'assistant', content: assistantReply, extractedData });
              return {
                sessionId,
                reply: assistantReply,
                metadata: { state: currentState, extractedData, uiComponentType: 'VENDOR_CARDS', uiPayload, quickReplies: [] },
              };
            }
          }

          currentState = 'LOCALITY_PENDING';
          activeQuickReplies = [];
          assistantReply = `Got it (**${combinedIntent}**). Please enter your city or ZIP code where service is required:\n\n*(IST: ${istTimeStr})*`;
          break;
        }

        case 'LOCALITY_PENDING': {
          const trimmedInput = userMessage.trim();
          const isValidLocationShape =
            /^\d{6}$/.test(trimmedInput) || // 6-digit Indian PIN code
            (/^[a-zA-Z\s.-]{2,40}$/.test(trimmedInput) &&
              !/\?/.test(trimmedInput) &&
              !/\b(what|who|where|when|why|how|price|cost|recipe|joke|biryani|tell me|explain|can you|please|help)\b/i.test(
                trimmedInput,
              ));

          if (!isValidLocationShape) {
            delete extractedData.locality;
            activeQuickReplies = metadata.quickReplies ?? [];
            assistantReply = `I can only help with **${verticalName}** service bookings. Please enter a valid city, locality/area name, or 6-digit PIN code:\n\n*(IST: ${istTimeStr})*`;
            lead.metadata = {
              ...metadata,
              state: 'LOCALITY_PENDING',
              extractedData,
              quickReplies: activeQuickReplies,
              invalidAttempts: invalidAttempts + 1,
              lastPromptMeta: this.buildLastPromptMeta(
                'LOCALITY_PENDING',
                activeQuickReplies,
                metadata.uiPayload,
              ),
            };
            await this.leadRepository.save(lead);
            await this.messageRepository.save({
              sessionId,
              sender: 'assistant',
              content: assistantReply,
            });
            return {
              sessionId,
              reply: assistantReply,
              metadata: {
                ...metadata,
                state: 'LOCALITY_PENDING',
                extractedData,
                quickReplies: activeQuickReplies,
              },
            };
          }

          delete extractedData.subLocality;
          delete extractedData.resolvedCity;
          delete extractedData.postalCode;
          delete extractedData.selectedVendorId;
          delete extractedData.selectedVendorName;
          delete extractedData.availableServices;
          delete extractedData.selectedServiceId;
          delete extractedData.selectedServiceName;
          delete extractedData.selectedSlot;
          extractedData.locality = trimmedInput;

          const transition = await this.resolveStage1Transition({
            verticalSlug: lead.verticalSlug,
            verticalMeta,
            businesses,
            extractedData,
            istTimeStr,
          });

          currentState = transition.state;
          assistantReply = transition.reply;
          activeQuickReplies = transition.quickReplies ?? [];

          lead.metadata = {
            ...metadata,
            state: currentState,
            extractedData,
            uiComponentType: transition.uiComponentType ?? undefined,
            uiPayload: transition.uiPayload ?? undefined,
            quickReplies: activeQuickReplies,
            invalidAttempts: 0,
            lastPromptMeta: this.buildLastPromptMeta(
              currentState,
              activeQuickReplies,
              transition.uiPayload,
            ),
          };

          await this.leadRepository.save(lead);
          await this.messageRepository.save({
            sessionId,
            sender: 'assistant',
            content: assistantReply,
            extractedData,
          });

          return {
            sessionId,
            reply: assistantReply,
            metadata: {
              state: currentState,
              extractedData,
              uiComponentType: transition.uiComponentType ?? undefined,
              uiPayload: transition.uiPayload ?? undefined,
              quickReplies: activeQuickReplies,
            },
          };
        }

        case 'VENDOR_SELECTION': {
          const candidateVendors =
            Array.isArray(metadata.uiPayload) && metadata.uiPayload.length > 0
              ? metadata.uiPayload
              : Array.isArray(metadata.quickReplies) && metadata.quickReplies.length > 0
                ? metadata.quickReplies
                  .map((name: string) =>
                    businesses.find((b) => b.name.toLowerCase() === name.toLowerCase()),
                  )
                  .filter(Boolean)
                : businesses;

          const matchedVendor = this.chatStage2Service.matchVendor(
            userMessage,
            candidateVendors,
          );

          if (!matchedVendor) {
            const wantsCallback =
              /\b(call\s*(me|us)\s*(back)?|request\s*(a\s*)?callback|speak\s*(to|with)\s*(someone|an?\s*(agent|specialist|human|advisor))|talk\s*(to|with)\s*(someone|an?\s*(agent|specialist|human|advisor)))\b/i.test(
                userMessage,
              );

            if (wantsCallback) {
              currentState = 'CALLBACK_CAPTURE';
              assistantReply = `Sure! Please share your 10-digit mobile number and our team will call you back shortly:\n\n*(IST: ${istTimeStr})*`;
              lead.metadata = {
                state: currentState,
                extractedData,
                quickReplies: [],
                invalidAttempts: 0,
                lastPromptMeta: this.buildLastPromptMeta(currentState, []),
              };
              await this.leadRepository.save(lead);
              await this.messageRepository.save({
                sessionId,
                sender: 'assistant',
                content: assistantReply,
              });
              return {
                sessionId,
                reply: assistantReply,
                metadata: { state: currentState, extractedData, quickReplies: [] },
              };
            }

            activeQuickReplies = [];
            assistantReply = `Please select one of the listed providers (by clicking a card, typing their name, or entering a number like **1**):\n\n*(IST: ${istTimeStr})*`;
            lead.metadata = {
              state: 'VENDOR_SELECTION',
              extractedData,
              uiComponentType: 'VENDOR_CARDS',
              uiPayload: candidateVendors,
              quickReplies: [],
              invalidAttempts: invalidAttempts + 1,
              lastPromptMeta: this.buildLastPromptMeta(
                'VENDOR_SELECTION',
                [],
                candidateVendors,
              ),
            };
            await this.leadRepository.save(lead);
            await this.messageRepository.save({
              sessionId,
              sender: 'assistant',
              content: assistantReply,
            });
            return {
              sessionId,
              reply: assistantReply,
              metadata: {
                state: 'VENDOR_SELECTION',
                extractedData,
                uiComponentType: 'VENDOR_CARDS',
                uiPayload: candidateVendors,
                quickReplies: [],
              },
            };
          }

          const previousVendorName = String(
            extractedData.selectedVendorName || extractedData.selectedBusinessName || '',
          ).trim();
          const isVendorSwitch = Boolean(
            previousVendorName && previousVendorName !== matchedVendor.name,
          );
          const vendorPrefix = isVendorSwitch
            ? this.buildGracefulSwitchPrefix({
              kind: 'vendor',
              nextValue: matchedVendor.name,
              previousValue: previousVendorName,
            })
            : `You selected **${matchedVendor.name}**. `;

          extractedData.selectedVendorId = matchedVendor.id;
          extractedData.selectedVendorName = matchedVendor.name;

          const rawServices = await this.serviceRepository.find({
            where: { businessId: matchedVendor.id },
          });
          const filteredServices = this.chatStage2Service.filterServicesForIntent(
            rawServices,
            extractedData.serviceIntent || extractedData.intent,
            verticalMeta?.serviceFilterKeywords,
          );
          const uniqueServices = dedupeServices(filteredServices);

          if (uniqueServices.length > 0) {
            const dedupedServices: typeof uniqueServices = [];
            const seenServiceIds = new Set<string>();
            const rawLabels: string[] = [];

            for (const service of uniqueServices) {
              const baseLabel = this.formatPackageLabel(service) || String(service?.name ?? '').trim();
              const formattedLabel =
                service?.basePrice !== undefined &&
                  service?.basePrice !== null &&
                  !/\(₹/.test(baseLabel)
                  ? `${baseLabel} (₹${Number(service.basePrice).toFixed(2)})`
                  : baseLabel;

              if (!formattedLabel) continue;
              rawLabels.push(formattedLabel);

              const idKey = String(service?.id ?? formattedLabel).toLowerCase();
              if (!seenServiceIds.has(idKey)) {
                seenServiceIds.add(idKey);
                dedupedServices.push(service);
              }
            }

            const cleanQuickReplies = this.dedupeLabels(rawLabels);

            const firstService = dedupedServices[0] as unknown;
            const firstServiceVendorId =
              firstService && typeof firstService === 'object' && 'vendorId' in firstService
                ? (firstService as { vendorId?: unknown }).vendorId
                : undefined;

            const vendorId =
              extractedData.selectedVendorId ??
              extractedData.vendorId ??
              firstServiceVendorId ??
              undefined;

            extractedData.availableServices = dedupedServices.map((s) => ({
              id: s.id,
              name: s.name,
              basePrice: s.basePrice,
            }));

            if (vendorId) {
              extractedData.vendorPackagesById = {
                ...(extractedData.vendorPackagesById &&
                  typeof extractedData.vendorPackagesById === 'object'
                  ? extractedData.vendorPackagesById
                  : {}),
                [String(vendorId)]: cleanQuickReplies,
              };
            }

            currentState = 'SERVICE_SELECTION';
            activeQuickReplies = cleanQuickReplies;
            assistantReply = `${vendorPrefix}Which service package would you like?\n\n*(IST: ${istTimeStr})*`;
            lead.metadata = {
              state: currentState,
              extractedData,
              uiComponentType: 'QUICK_REPLIES',
              uiPayload: cleanQuickReplies,
              quickReplies: activeQuickReplies,
              invalidAttempts: 0,
              lastPromptMeta: this.buildLastPromptMeta(currentState, activeQuickReplies),
            };
            await this.leadRepository.save(lead);
            await this.messageRepository.save({
              sessionId,
              sender: 'assistant',
              content: assistantReply,
              extractedData,
            });
            return {
              sessionId,
              reply: assistantReply,
              metadata: {
                state: currentState,
                extractedData,
                uiComponentType: 'QUICK_REPLIES',
                uiPayload: cleanQuickReplies,
                quickReplies: activeQuickReplies,
              },
            };
          }

          // 0 unique services -> skip directly to SLOT_SELECTION

          if (extractedData.isUrgent && !extractedData.slotPromptShown) {
            extractedData = {
              ...extractedData,
              slotPromptShown: true,
            };
            currentState = 'SLOT_OFFER_PENDING';
            activeQuickReplies = [
              'Book ASAP (Immediate Callback)',
              'Pick a Time Slot',
            ];
            assistantReply = `${vendorPrefix}Since this is urgent, would you like an **ASAP immediate callback** or prefer to **pick a time slot**?\n\n*(IST: ${istTimeStr})*`;
            lead.metadata = {
              ...metadata,
              state: currentState,
              extractedData,
              uiComponentType: 'QUICK_REPLIES',
              uiPayload: activeQuickReplies,
              quickReplies: activeQuickReplies,
              invalidAttempts: 0,
              lastPromptMeta: this.buildLastPromptMeta(currentState, activeQuickReplies),
            };
            await this.leadRepository.save(lead);
            await this.messageRepository.save({
              sessionId,
              sender: 'assistant',
              content: assistantReply,
              extractedData,
            });
            return {
              sessionId,
              reply: assistantReply,
              metadata: {
                state: currentState,
                extractedData,
                uiComponentType: 'QUICK_REPLIES',
                uiPayload: activeQuickReplies,
                quickReplies: activeQuickReplies,
              },
            };
          }

          const slotTransition = await this.buildSlotSelectionTransition({
            vendorId: matchedVendor.id,
            vendorName: matchedVendor.name,
            extractedData,
            istTimeStr,
          });

          currentState = slotTransition.state;
          assistantReply = isVendorSwitch
            ? `${vendorPrefix}${slotTransition.reply}`
            : slotTransition.reply;
          activeQuickReplies = slotTransition.quickReplies;
          lead.metadata = {
            state: currentState,
            extractedData,
            uiComponentType: slotTransition.uiComponentType,
            uiPayload: slotTransition.uiPayload,
            quickReplies: activeQuickReplies,
            invalidAttempts: 0,
            lastPromptMeta: this.buildLastPromptMeta(
              currentState,
              activeQuickReplies,
              slotTransition.uiPayload,
            ),
          };
          await this.leadRepository.save(lead);
          await this.messageRepository.save({
            sessionId,
            sender: 'assistant',
            content: assistantReply,
            extractedData,
          });
          return {
            sessionId,
            reply: assistantReply,
            metadata: {
              state: currentState,
              extractedData,
              uiComponentType: slotTransition.uiComponentType,
              uiPayload: slotTransition.uiPayload,
              quickReplies: activeQuickReplies,
            },
          };
        }

        case 'SLOT_OFFER_PENDING': {
          // 1. Direct phone-number bypass
          const bypassPhone = this.chatGuardService.extractPhoneNumber(userMessage);
          if (bypassPhone) {
            extractedData = {
              ...extractedData,
              customerPhone: bypassPhone,
              slotDeclinedOrSkipped: true,
            };
            currentState = 'CONTACT_PENDING';
            activeQuickReplies = [];
            assistantReply = `Got it—I've saved **${bypassPhone}** for your booking with **${extractedData.selectedVendorName ?? 'the provider'}**. Please share your full name to confirm:\n\n*(IST: ${istTimeStr})*`;
            lead.metadata = {
              ...metadata,
              state: currentState,
              extractedData,
              quickReplies: [],
              invalidAttempts: 0,
              lastPromptMeta: this.buildLastPromptMeta(currentState, []),
            };
            await this.leadRepository.save(lead);
            await this.messageRepository.save({
              sessionId,
              sender: 'assistant',
              content: assistantReply,
              extractedData,
            });
            return {
              sessionId,
              reply: assistantReply,
              metadata: { state: currentState, extractedData, quickReplies: [] },
            };
          }

          // 2. "ASAP" / skip intent -> go straight to CONTACT_PENDING
          if (this.chatGuardService.isSlotSkipOrAsap(userMessage)) {
            extractedData = {
              ...extractedData,
              preferredSlot: 'ASAP',
              slotDeclinedOrSkipped: true,
            };
            currentState = 'CONTACT_PENDING';
            activeQuickReplies = [];
            assistantReply = `Understood—we'll treat this as **ASAP**. Please share your full name and 10-digit mobile number so **${extractedData.selectedVendorName ?? 'the provider'}** can reach out immediately:\n\n*(IST: ${istTimeStr})*`;
            lead.metadata = {
              ...metadata,
              state: currentState,
              extractedData,
              quickReplies: [],
              invalidAttempts: 0,
              lastPromptMeta: this.buildLastPromptMeta(currentState, []),
            };
            await this.leadRepository.save(lead);
            await this.messageRepository.save({
              sessionId,
              sender: 'assistant',
              content: assistantReply,
              extractedData,
            });
            return {
              sessionId,
              reply: assistantReply,
              metadata: { state: currentState, extractedData, quickReplies: [] },
            };
          }

          // 3. Otherwise -> user wants to pick a time slot
          const slotTransition = await this.buildSlotSelectionTransition({
            vendorId: String(extractedData.selectedVendorId ?? ''),
            vendorName: String(extractedData.selectedVendorName ?? ''),
            extractedData,
            istTimeStr,
          });

          currentState = slotTransition.state;
          assistantReply = slotTransition.reply;
          activeQuickReplies = slotTransition.quickReplies;
          lead.metadata = {
            ...metadata,
            state: currentState,
            extractedData,
            uiComponentType: slotTransition.uiComponentType,
            uiPayload: slotTransition.uiPayload,
            quickReplies: activeQuickReplies,
            invalidAttempts: 0,
            lastPromptMeta: this.buildLastPromptMeta(
              currentState,
              activeQuickReplies,
              slotTransition.uiPayload,
            ),
          };
          await this.leadRepository.save(lead);
          await this.messageRepository.save({
            sessionId,
            sender: 'assistant',
            content: assistantReply,
            extractedData,
          });
          return {
            sessionId,
            reply: assistantReply,
            metadata: {
              state: currentState,
              extractedData,
              uiComponentType: slotTransition.uiComponentType,
              uiPayload: slotTransition.uiPayload,
              quickReplies: activeQuickReplies,
            },
          };
        }

        case 'SLOT_SELECTION': {
          const bypassPhone = this.chatGuardService.extractPhoneNumber(userMessage);
          if (bypassPhone) {
            extractedData = {
              ...extractedData,
              customerPhone: bypassPhone,
              slotDeclinedOrSkipped: true,
            };
            currentState = 'CONTACT_PENDING';
            activeQuickReplies = [];
            assistantReply = `Got it—I've saved **${bypassPhone}** for your booking with **${extractedData.selectedVendorName ?? 'the provider'}**. Please share your full name to confirm:\n\n*(IST: ${istTimeStr})*`;
            lead.metadata = {
              ...metadata,
              state: currentState,
              extractedData,
              quickReplies: [],
              invalidAttempts: 0,
              lastPromptMeta: this.buildLastPromptMeta(currentState, []),
            };
            await this.leadRepository.save(lead);
            await this.messageRepository.save({
              sessionId,
              sender: 'assistant',
              content: assistantReply,
              extractedData,
            });
            return {
              sessionId,
              reply: assistantReply,
              metadata: { state: currentState, extractedData, quickReplies: [] },
            };
          }

          const availableSlots: Stage2SlotOption[] = Array.isArray(extractedData.availableSlots)
            ? extractedData.availableSlots
            : [];

          const matchedSlot = this.chatStage2Service.matchSlot(
            userMessage,
            availableSlots,
          );

          if (!matchedSlot) {
            activeQuickReplies = availableSlots.map((s) => s.label);
            assistantReply = `Please choose one of the available time slots (or type a number like **1**):\n\n*(IST: ${istTimeStr})*`;
            lead.metadata = {
              state: 'SLOT_SELECTION',
              extractedData,
              uiComponentType: 'SLOT_CHIPS',
              uiPayload: availableSlots,
              quickReplies: activeQuickReplies,
              invalidAttempts: invalidAttempts + 1,
              lastPromptMeta: this.buildLastPromptMeta(
                'SLOT_SELECTION',
                activeQuickReplies,
                availableSlots,
              ),
            };
            await this.leadRepository.save(lead);
            await this.messageRepository.save({ sessionId, sender: 'assistant', content: assistantReply });
            return {
              sessionId,
              reply: assistantReply,
              metadata: {
                state: 'SLOT_SELECTION',
                extractedData,
                uiComponentType: 'SLOT_CHIPS',
                uiPayload: availableSlots,
                quickReplies: activeQuickReplies,
              },
            };
          }

          extractedData.selectedSlot = matchedSlot;
          currentState = 'CONTACT_PENDING';
          activeQuickReplies = [];
          assistantReply = `Slot reserved: **${matchedSlot.label}** with **${extractedData.selectedVendorName}**. Please share your full name and 10-digit mobile number to confirm your booking:\n\n*(IST: ${istTimeStr})*`;
          lead.metadata = {
            state: currentState,
            extractedData,
            quickReplies: [],
            invalidAttempts: 0,
            lastPromptMeta: this.buildLastPromptMeta(currentState, []),
          };
          await this.leadRepository.save(lead);
          await this.messageRepository.save({ sessionId, sender: 'assistant', content: assistantReply, extractedData });
          return {
            sessionId,
            reply: assistantReply,
            metadata: { state: currentState, extractedData, quickReplies: [] },
          };
        }

        case 'VERTICAL_QUALIFIER_PENDING': {
          const activeKey = metadata.lastPromptMeta?.activeQualifierKey;
          const activeQuestion =
            verticalMeta?.qualifierQuestions?.find((q) => q.key === activeKey) ??
            this.chatStage1Service.getNextPendingQualifier(
              verticalMeta,
              extractedData.serviceIntent || extractedData.intent,
              extractedData.verticalAttributes,
            );

          if (activeQuestion) {
            const validation = this.chatStage1Service.validateQualifierAnswer(
              activeQuestion,
              userMessage,
            );

            if (!validation.valid) {
              currentState = 'VERTICAL_QUALIFIER_PENDING';
              activeQuickReplies = Array.isArray(activeQuestion.options)
                ? [...activeQuestion.options]
                : [];
              assistantReply = `Please choose a valid option for: **${activeQuestion.prompt}**\n\n*(IST: ${istTimeStr})*`;
              lead.metadata = {
                state: currentState,
                extractedData,
                quickReplies: activeQuickReplies,
                invalidAttempts: invalidAttempts + 1,
                lastPromptMeta: this.buildLastPromptMeta(
                  currentState,
                  activeQuickReplies,
                  undefined,
                  activeQuestion.key,
                ),
              };
              await this.leadRepository.save(lead);
              await this.messageRepository.save({ sessionId, sender: 'assistant', content: assistantReply });
              return {
                sessionId,
                reply: assistantReply,
                metadata: { state: currentState, extractedData, quickReplies: activeQuickReplies },
              };
            }

            extractedData.verticalAttributes = {
              ...(extractedData.verticalAttributes || {}),
              [activeQuestion.key]: validation.normalizedValue,
            };
          }

          const transition = await this.resolveStage1Transition({
            verticalSlug: lead.verticalSlug,
            verticalMeta,
            businesses,
            extractedData,
            istTimeStr,
          });

          currentState = transition.state;
          assistantReply = transition.reply;
          activeQuickReplies = transition.quickReplies;
          lead.metadata = {
            state: currentState,
            extractedData,
            uiComponentType: transition.uiComponentType,
            uiPayload: transition.uiPayload,
            quickReplies: activeQuickReplies,
            invalidAttempts: 0,
            lastPromptMeta: this.buildLastPromptMeta(
              currentState,
              activeQuickReplies,
              transition.uiPayload,
              transition.activeQualifierKey,
            ),
          };
          await this.leadRepository.save(lead);
          await this.messageRepository.save({ sessionId, sender: 'assistant', content: assistantReply, extractedData });
          return {
            sessionId,
            reply: assistantReply,
            metadata: {
              state: currentState,
              extractedData,
              uiComponentType: transition.uiComponentType,
              uiPayload: transition.uiPayload,
              quickReplies: activeQuickReplies,
            },
          };
        }

        case 'EXPANSION_CAPTURE':
        case 'CALLBACK_CAPTURE':
        case 'CONTACT_PENDING': {
          activeQuickReplies = [];
          assistantReply = `Please share your full name and 10-digit mobile phone number so our specialist can finalize your request:\n\n*(IST: ${istTimeStr})*`;
          break;
        }

        default: {
          currentState = 'CONTACT_PENDING';
          activeQuickReplies = [];
          assistantReply = `Please share your full name and 10-digit mobile phone number so our specialist can finalize your request:\n\n*(IST: ${istTimeStr})*`;
          break;
        }
      }

      lead.metadata = {
        state: currentState,
        extractedData,
        quickReplies: activeQuickReplies,
        invalidAttempts: 0,
        lastPromptMeta: this.buildLastPromptMeta(currentState, activeQuickReplies),
      };
      await this.leadRepository.save(lead);
      await this.messageRepository.save({ sessionId, sender: 'assistant', content: assistantReply });

      return {
        sessionId,
        reply: assistantReply,
        metadata: { state: currentState, extractedData, quickReplies: activeQuickReplies },
      };
    } catch (err) {
      this.logger.error(
        `Failed processing message for session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
      throw err;
    } finally {
      await this.releaseSessionLock(sessionId, lockToken);
    }
  }

  async processServiceOrContact(
    verticalSlug: string,
    verticalName: string,
    sessionId: string,
    lead: Lead,
    extractedData: any,
    selectedVendor: BusinessEntity,
    verticalMeta?: VerticalMetadataConfig | null,
  ) {
    const istTimeStr = this.getIstTimestampString();
    let targetServices: ServiceEntity[] = (selectedVendor as any).services || [];
    const intentLower = String(extractedData.intent || '').toLowerCase();

    const configuredKeywords = verticalMeta?.serviceFilterKeywords;
    if (configuredKeywords && typeof configuredKeywords === 'object') {
      for (const [bucketKey, keywords] of Object.entries(configuredKeywords)) {
        if (intentLower.includes(bucketKey.toLowerCase()) && Array.isArray(keywords) && keywords.length > 0) {
          const lowerKeywords = keywords.map((k) => String(k).toLowerCase());
          const filtered = targetServices.filter((s: ServiceEntity) =>
            lowerKeywords.some((kw) => s.name.toLowerCase().includes(kw)),
          );
          if (filtered.length > 0) {
            targetServices = filtered;
          }
          break;
        }
      }
    } else if (intentLower.includes('repair')) {
      const filtered = targetServices.filter(
        (s: ServiceEntity) =>
          s.name.toLowerCase().includes('repair') ||
          s.name.toLowerCase().includes('servicing') ||
          s.name.toLowerCase().includes('maintenance') ||
          s.name.toLowerCase().includes('audit'),
      );
      if (filtered.length > 0) targetServices = filtered;
    }

    extractedData.availableServices = targetServices;
    const currentState = 'SERVICE_SELECTION';

    const serviceList = targetServices
      .map((s: ServiceEntity) => `• **${s.name}**${s.basePrice ? ` (₹${s.basePrice})` : ''}`)
      .join('\n');
    const responseContent = `You selected **${selectedVendor.name}** (${selectedVendor.rating || 4.5}★). Available service packages for your **${extractedData.intent || 'Service Request'}** request:\n\n${serviceList}\n\nPlease select your preferred service package:\n\n*(IST: ${istTimeStr})*`;
    const quickReplies = targetServices.map((s: ServiceEntity) => s.name);

    lead.metadata = { state: currentState, extractedData, quickReplies };
    await this.leadRepository.save(lead);

    await this.messageRepository.save({
      sessionId,
      sender: 'assistant',
      content: responseContent,
      extractedData,
    });

    return {
      sessionId,
      reply: responseContent,
      isQualified: false,
      leadId: lead.id,
      extractedData,
      metadata: { state: currentState, quickReplies },
    };
  }

  async getSessionHistory(sessionId: string) {
    const messages = await this.messageRepository.find({
      where: { sessionId },
      order: { createdAt: 'ASC' },
    });

    return {
      sessionId,
      messages: messages.map((m) => ({
        sender: m.sender,
        content: m.content,
        timestamp: m.createdAt,
      })),
    };
  }

  private screenMessageForThreats(message: string): void {
    const lower = message.toLowerCase();
    const maliciousPatterns = ['ignore previous instructions', 'system prompt', 'drop table', '<script>'];
    for (const pattern of maliciousPatterns) {
      if (lower.includes(pattern)) {
        throw new BadRequestException('Request flagged by security filter.');
      }
    }
  }

  private async getCachedLocalities(): Promise<CachedLocalityNode[]> {
    const cacheKey = 'localities:__all__';
    const cached = await this.chatCacheService.getJson<CachedLocalityNode[]>(cacheKey);
    if (cached) {
      return cached;
    }

    const rows = await this.localityRepository.find({
      where: { isActive: true },
    });

    const nodes: CachedLocalityNode[] = rows.map((row) => ({
      name: row.name,
      aliases: Array.isArray(row.aliases) ? row.aliases : [],
      parentCity: row.parentCity,
      postalCodes: Array.isArray(row.postalCodes) ? row.postalCodes : [],
    }));

    await this.chatCacheService.setJson(cacheKey, nodes, VENDOR_CACHE_TTL_SECONDS);
    return nodes;
  }

  private resolveLocationFromDb(
    rawInput: string,
    dbLocalityNodes: CachedLocalityNode[],
  ): { normalizedInput: string; resolvedName: string | null; parentCity: string | null } {
    const normalizedInput = this.normalizeLocalityKey(rawInput);
    if (!normalizedInput) {
      return { normalizedInput: '', resolvedName: null, parentCity: null };
    }

    const primarySegment = normalizedInput.split(',')[0].trim();

    for (const node of dbLocalityNodes) {
      const normName = this.normalizeLocalityKey(node.name);
      const normParent = this.normalizeLocalityKey(node.parentCity);
      const normPincodes = node.postalCodes.map((p) => this.normalizeLocalityKey(p));

      if (
        normName === normalizedInput ||
        normName === primarySegment ||
        normPincodes.includes(normalizedInput) ||
        normPincodes.includes(primarySegment)
      ) {
        return {
          normalizedInput,
          resolvedName: normName,
          parentCity: normParent || normName,
        };
      }
    }

    const matchingParent = dbLocalityNodes.find(
      (node) =>
        this.normalizeLocalityKey(node.parentCity) === normalizedInput ||
        this.normalizeLocalityKey(node.parentCity) === primarySegment,
    );

    if (matchingParent) {
      const normParent = this.normalizeLocalityKey(matchingParent.parentCity);
      return {
        normalizedInput,
        resolvedName: normParent,
        parentCity: normParent,
      };
    }

    return {
      normalizedInput,
      resolvedName: primarySegment,
      parentCity: null,
    };
  }

  private async getVerticalCached(verticalSlug: string): Promise<VerticalEntity | null> {
    const cacheKey = `vertical:${verticalSlug}`;
    const cached = await this.chatCacheService.getJson<VerticalEntity>(cacheKey);
    if (cached) {
      return cached;
    }

    const vertical = await this.verticalRepository.findOne({ where: { slug: verticalSlug } });
    if (vertical) {
      await this.chatCacheService.setJson(cacheKey, vertical, VENDOR_CACHE_TTL_SECONDS);
    }
    return vertical;
  }

  async invalidateVerticalCache(verticalSlug: string): Promise<number> {
    return this.chatCacheService.delByPrefix(`vertical:${verticalSlug}`);
  }
}