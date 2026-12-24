// apps/api/src/modules/dispatch/dispatch.processor.ts
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { Logger } from '@nestjs/common';

export interface LeadDispatchJobData {
  leadId: string;
  vendorId?: string;
  selectedVendorId?: string;
  selectedVendorName?: string;
  tenantId?: string;
}

@Processor('lead-dispatch')
export class DispatchProcessor extends WorkerHost {
  private readonly logger = new Logger(DispatchProcessor.name);

  async process(job: Job<LeadDispatchJobData>): Promise<any> {
    const { leadId, vendorId, selectedVendorId, selectedVendorName } = job.data;
    const vendorLabel = selectedVendorName || selectedVendorId || vendorId || 'Assigned Provider';
    const effectiveVendorId = selectedVendorId || vendorId || '';

    this.logger.log(`Dispatching lead ${leadId} to vendor ${vendorLabel}...`);

    // Simulate checking vendor acknowledgment within time window (e.g., 15 mins)
    const acknowledged = await this.checkVendorAcknowledgment(leadId, effectiveVendorId);

    if (!acknowledged) {
      this.logger.warn(`Vendor ${vendorLabel} missed lead ${leadId}. Triggering fallback re-routing...`);
      await this.triggerFallbackRouting(leadId);
      return { status: 'RE_ROUTED', leadId };
    }

    this.logger.log(`Vendor successfully acknowledged lead ${leadId}`);
    return { status: 'DISPATCHED_SUCCESS', leadId };
  }

  private async checkVendorAcknowledgment(leadId: string, vendorId: string): Promise<boolean> {
    // Database query logic to check if vendor accepted in agent portal
    return true;
  }

  private async triggerFallbackRouting(leadId: string): Promise<void> {
    // Re-assign lead to secondary backup vendor in the same zone
  }
}