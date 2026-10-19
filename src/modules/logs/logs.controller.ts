import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '../../guards/auth.guard';
import { LogsService } from './logs.service';
import express from 'express';
@Controller('logs')
@UseGuards(AuthGuard)
export class LogsController {
  constructor(private readonly logsService: LogsService) {}
  @Get()
  async getLogs(@Req() req: any) {
    return this.logsService.getLogs(req);
  }
  @Post('send')
  async sendLogs(@Req() req: any, @Body() body: any) {
    return this.logsService.sendLogs(body, req.user.keyId, req.user.id);
  }

  @Get('stream')
  async startSSE(@Req() req: any, @Res() res: express.Response) {
    return this.logsService.startSSE(req, res);
  }
}
