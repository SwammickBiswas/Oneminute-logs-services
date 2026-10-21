import {
  Body,
  Controller,
  Get,
  Headers,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { BillingService } from './billing.service';
import { AuthGuard } from '../../guards/auth.guard';

@Controller('billing')
export class BillingController {
  constructor(private readonly billingService: BillingService) {}

  @Get('current')
  @UseGuards(AuthGuard)
  async getCurrent(@Req() req: any) {
    const userId = req.user?.id;
    try {
      const result = await this.billingService.getCurrentPlan(req);
      return result;
    } catch (error) {
      console.error('[BillingController] GET /billing/current failed', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  @Get('invoices')
  @UseGuards(AuthGuard)
  async getInvoices(@Req() req: any) {
    const userId = req.user?.id;
    try {
      const result = await this.billingService.getInvoices(userId);
      return result;
    } catch (error) {
      console.error('[BillingController] GET /billing/invoices failed', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  @Post()
  @UseGuards(AuthGuard)
  async createBillingSession(
    @Req() req: any,
    @Body('plan') selectedPlan: string,
  ) {
    const userId = req.user?.id;
    try {
      const result = await this.billingService.createBillingSession(
        userId,
        selectedPlan,
      );
      return result;
    } catch (error) {}
  }

  @Post('portal')
  @UseGuards(AuthGuard)
  async createPortalSession(@Req() req: any) {
    const userId = req.user?.id;
    try {
      const result = await this.billingService.createPortalSessions(userId);
      return result;
    } catch (error) {
      throw error;
    }
  }

  @Post('webhook')
  async handleStripeWebhook(
    @Req() req: any,
    @Headers('stripe-signature') signature?: string,
  ) {
    try {
      const result = await this.billingService.handleStripeWebhook(
        signature,
        req.rawBody,
      );
      return result;
    } catch (error) {
      throw error;
    }
  }
}
