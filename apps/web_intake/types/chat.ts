// apps/web_intake/types/chat.ts

export interface QuoteDetails {
  baseRate: number;
  estimatedTotal: number;
  currency: string;
}

export interface VendorItem {
  id: string;
  name: string;
  rating?: number;
  locality?: string;
  [key: string]: unknown;
}

export interface SlotItem {
  id?: string;
  label?: string;
  startIso?: string;
  endIso?: string;
  [key: string]: unknown;
}

export type UiComponentType =
  | 'LOCALITY_CHIPS'
  | 'VENDOR_CARDS'
  | 'SLOT_CHIPS'
  | 'EXPANSION_CAPTURE'
  | 'CALLBACK_PHONE'
  | 'NONE';

export type ExpectedInputType =
  | 'TEXT'
  | 'ORDINAL'
  | 'LOCALITY'
  | 'SLOT'
  | 'PHONE'
  | 'CALLBACK_PHONE'
  | 'NONE';

export interface ChatMetadata {
  step?: string;
  state?: string;
  stepIndex?: number;
  paymentUrl?: string;
  appointmentId?: string;
  quote?: QuoteDetails;
  quickReplies?: string[];
  uiComponentType?: UiComponentType;
  uiPayload?: Array<VendorItem | SlotItem | string>;
  expectedInputType?: ExpectedInputType;
  selectedSlot?: SlotItem;
  isTerminal?: boolean;
}

export interface Message {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp?: string;
  metadata?: ChatMetadata;
}

export interface ChatSessionResponse {
  sessionId: string;
  status: string;
  state?: string;
  initialMessage?: string;
  metadata?: ChatMetadata;
}

export interface ChatMessageResponse {
  reply: string;
  conversationId?: string;
  sessionId?: string;
  state?: string;
  metadata?: ChatMetadata;
}