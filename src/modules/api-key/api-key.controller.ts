import { Controller, Delete, Get, Param, Post, Req } from '@nestjs/common';
import { ApiKeyService } from './api-key.service';

@Controller('api-keys')
export class ApiKeyController {
  constructor(private readonly apiKeyService: ApiKeyService) {}
  @Post()
  async createApiKey(@Req() req: any) {
    return this.apiKeyService.createApiKey('user_3Iclqd6Yj4KHdSCfyngQoWDQ1pU');
  }
  @Get()
  async listApiKeys(@Req() req: any) {
    return this.apiKeyService.listApiKeys('user_3Iclqd6Yj4KHdSCfyngQoWDQ1pU');
  }
  @Get(':id')
  async apiKeyLastUsed(@Req() req: any, @Param('id') id: string) {
    return this.apiKeyService.getApiKeyLastUsed(id);
  }
  @Delete(':id')
  async deleteApiKey(@Req() req: any, @Param('id') id: string) {
    return this.apiKeyService.deleteApiKey(
      'user_3Iclqd6Yj4KHdSCfyngQoWDQ1pU',
      id,
    );
  }
  @Post(':id/regenerate')
  async regenerateApiKey(@Req() req: any, @Param('id') id: string) {
    return this.apiKeyService.regenerateApiKey(req.user.id, id);
  }
}
