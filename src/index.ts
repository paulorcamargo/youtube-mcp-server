import 'dotenv/config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { google } from 'googleapis';
import { YoutubeTranscript } from 'youtube-transcript';
import { z } from 'zod';

const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY ?? '';

const youtube = google.youtube({ version: 'v3', auth: YOUTUBE_API_KEY });

const server = new McpServer({
  name: 'youtube-mcp-server',
  version: '2.0.0',
});

// ─── helpers ─────────────────────────────────────────────────────────────────

function extractVideoId(input: string): string {
  try {
    if (input.includes('youtube.com/watch')) {
      return new URL(input).searchParams.get('v') ?? input;
    }
    if (input.includes('youtu.be/')) {
      return input.split('youtu.be/')[1].split(/[?#]/)[0];
    }
    if (input.includes('youtube.com/shorts/')) {
      return input.split('/shorts/')[1].split(/[?#]/)[0];
    }
  } catch {
    // fall through
  }
  return input.trim();
}

function formatTime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function noApiKey() {
  return {
    content: [{ type: 'text' as const, text: 'Erro: YOUTUBE_API_KEY não configurada. Defina a variável de ambiente YOUTUBE_API_KEY.' }],
    isError: true,
  };
}

async function resolveChannelId(input: string): Promise<string> {
  if (input.startsWith('UC') && !input.startsWith('@')) return input;
  const res = await youtube.search.list({
    part: ['snippet'],
    q: input,
    type: ['channel'],
    maxResults: 1,
  });
  const id = res.data.items?.[0]?.snippet?.channelId;
  if (!id) throw new Error(`Canal não encontrado: ${input}`);
  return id;
}

// ─── tool: search_videos ─────────────────────────────────────────────────────

server.tool(
  'search_videos',
  'Busca vídeos no YouTube por palavra-chave ou frase',
  {
    query:      z.string().describe('Termo de busca'),
    maxResults: z.number().min(1).max(50).optional().default(10).describe('Número máximo de resultados (padrão: 10)'),
    language:   z.string().optional().describe('Código de idioma dos resultados, ex: pt, en, es'),
    order:      z.enum(['relevance', 'date', 'viewCount', 'rating']).optional().default('relevance')
                 .describe('Ordenação: relevance, date, viewCount, rating'),
  },
  async ({ query, maxResults, language, order }) => {
    if (!YOUTUBE_API_KEY) return noApiKey();
    try {
      const res = await youtube.search.list({
        part: ['snippet'],
        q: query,
        maxResults: maxResults ?? 10,
        relevanceLanguage: language,
        order: order ?? 'relevance',
        type: ['video'],
      });

      const videos = (res.data.items ?? []).map(item => ({
        videoId:     item.id?.videoId,
        title:       item.snippet?.title,
        description: item.snippet?.description?.substring(0, 200),
        channel:     item.snippet?.channelTitle,
        publishedAt: item.snippet?.publishedAt,
        url:         `https://www.youtube.com/watch?v=${item.id?.videoId}`,
      }));

      return { content: [{ type: 'text', text: JSON.stringify(videos, null, 2) }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text', text: `Erro na busca: ${msg}` }], isError: true };
    }
  }
);

// ─── tool: get_video_info ────────────────────────────────────────────────────

server.tool(
  'get_video_info',
  'Obtém informações detalhadas de um vídeo do YouTube: título, descrição, canal, duração, estatísticas e tags',
  {
    videoId: z.string().describe('ID ou URL completa do vídeo do YouTube'),
  },
  async ({ videoId }) => {
    if (!YOUTUBE_API_KEY) return noApiKey();
    try {
      const id = extractVideoId(videoId);
      const res = await youtube.videos.list({
        part: ['snippet', 'contentDetails', 'statistics'],
        id: [id],
      });

      const video = res.data.items?.[0];
      if (!video) {
        return { content: [{ type: 'text', text: `Vídeo não encontrado: ${id}` }], isError: true };
      }

      const info = {
        videoId:         video.id,
        title:           video.snippet?.title,
        description:     video.snippet?.description,
        channel:         video.snippet?.channelTitle,
        channelId:       video.snippet?.channelId,
        publishedAt:     video.snippet?.publishedAt,
        duration:        video.contentDetails?.duration,
        defaultLanguage: video.snippet?.defaultLanguage,
        tags:            video.snippet?.tags,
        viewCount:       video.statistics?.viewCount,
        likeCount:       video.statistics?.likeCount,
        commentCount:    video.statistics?.commentCount,
        url:             `https://www.youtube.com/watch?v=${video.id}`,
      };

      return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text', text: `Erro ao obter informações do vídeo: ${msg}` }], isError: true };
    }
  }
);

// ─── tool: get_video_transcript ──────────────────────────────────────────────

server.tool(
  'get_video_transcript',
  'Obtém a transcrição/script completo de um vídeo do YouTube. Não requer autenticação — funciona com qualquer vídeo que possua legendas automáticas ou manuais.',
  {
    videoId:  z.string().describe('ID ou URL do vídeo do YouTube'),
    language: z.string().optional().describe('Código ISO do idioma da transcrição (ex: pt, en, es). Omita para usar o idioma padrão do vídeo.'),
    format:   z.enum(['text', 'timestamped', 'segments']).optional().default('text')
               .describe('"text" = texto corrido | "timestamped" = com timestamps | "segments" = JSON com cada segmento'),
  },
  async ({ videoId, language, format }) => {
    try {
      const id = extractVideoId(videoId);

      const segments = await YoutubeTranscript.fetchTranscript(id, language ? { lang: language } : {});

      if (!segments || segments.length === 0) {
        return {
          content: [{ type: 'text', text: 'Transcrição não disponível para este vídeo.' }],
          isError: true,
        };
      }

      // The library may return offset in ms (srv3 format) or seconds (classic format).
      // A typical caption duration < 100 → seconds; ≥ 100 → milliseconds.
      const isMs = segments[0].duration >= 100;
      const toSec = (v: number) => isMs ? v / 1000 : v;

      let result: string;

      if (format === 'segments') {
        result = JSON.stringify(
          segments.map(s => ({
            time:     formatTime(toSec(s.offset)),
            duration: toSec(s.duration).toFixed(2) + 's',
            text:     s.text,
          })),
          null, 2
        );
      } else if (format === 'timestamped') {
        result = segments
          .map(s => `[${formatTime(toSec(s.offset))}] ${s.text}`)
          .join('\n');
      } else {
        result = segments
          .map(s => s.text)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
      }

      return { content: [{ type: 'text', text: result }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{
          type: 'text',
          text: `Erro ao obter transcrição: ${msg}\n\nVerifique se o vídeo possui legendas disponíveis e se o ID/URL está correto.`,
        }],
        isError: true,
      };
    }
  }
);

// ─── tool: get_channel_videos ─────────────────────────────────────────────────

server.tool(
  'get_channel_videos',
  'Lista os vídeos mais recentes de um canal do YouTube',
  {
    channelId:  z.string().describe('ID do canal (UCxxx...) ou handle (@nomeCanal)'),
    maxResults: z.number().min(1).max(50).optional().default(10).describe('Número máximo de vídeos (padrão: 10)'),
    order:      z.enum(['date', 'viewCount', 'rating']).optional().default('date')
                 .describe('Ordenação: date, viewCount, rating'),
  },
  async ({ channelId, maxResults, order }) => {
    if (!YOUTUBE_API_KEY) return noApiKey();
    try {
      const resolvedId = await resolveChannelId(channelId);

      const res = await youtube.search.list({
        part: ['snippet'],
        channelId: resolvedId,
        maxResults: maxResults ?? 10,
        order: order ?? 'date',
        type: ['video'],
      });

      const videos = (res.data.items ?? []).map(item => ({
        videoId:     item.id?.videoId,
        title:       item.snippet?.title,
        publishedAt: item.snippet?.publishedAt,
        description: item.snippet?.description?.substring(0, 150),
        url:         `https://www.youtube.com/watch?v=${item.id?.videoId}`,
      }));

      return { content: [{ type: 'text', text: JSON.stringify(videos, null, 2) }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text', text: `Erro ao listar vídeos do canal: ${msg}` }], isError: true };
    }
  }
);

// ─── tool: get_transcript_summary_info ───────────────────────────────────────

server.tool(
  'get_video_full_script',
  'Obtém informações do vídeo E a transcrição completa em uma única chamada. Útil para análise de conteúdo.',
  {
    videoId:  z.string().describe('ID ou URL do vídeo do YouTube'),
    language: z.string().optional().describe('Código ISO do idioma da transcrição (ex: pt, en). Opcional.'),
  },
  async ({ videoId, language }) => {
    const id = extractVideoId(videoId);
    const results: Record<string, unknown> = { videoId: id };

    // Video info (if API key present)
    if (YOUTUBE_API_KEY) {
      try {
        const res = await youtube.videos.list({
          part: ['snippet', 'contentDetails', 'statistics'],
          id: [id],
        });
        const video = res.data.items?.[0];
        if (video) {
          results.title       = video.snippet?.title;
          results.channel     = video.snippet?.channelTitle;
          results.publishedAt = video.snippet?.publishedAt;
          results.duration    = video.contentDetails?.duration;
          results.viewCount   = video.statistics?.viewCount;
          results.description = video.snippet?.description;
          results.url         = `https://www.youtube.com/watch?v=${id}`;
        }
      } catch {
        results.infoError = 'Não foi possível obter informações do vídeo (verifique YOUTUBE_API_KEY)';
      }
    }

    // Transcript
    try {
      const segments = await YoutubeTranscript.fetchTranscript(id, language ? { lang: language } : {});
      const isMs = segments.length > 0 && segments[0].duration >= 100;
      const toSec = (v: number) => isMs ? v / 1000 : v;

      results.transcript = segments
        .map(s => s.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();

      results.transcriptSegments = segments.length;
      results.transcriptDuration = segments.length > 0
        ? formatTime(toSec(segments[segments.length - 1].offset + segments[segments.length - 1].duration))
        : '0:00';
    } catch (err: unknown) {
      results.transcriptError = err instanceof Error ? err.message : String(err);
    }

    return { content: [{ type: 'text', text: JSON.stringify(results, null, 2) }] };
  }
);

// ─── start ───────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
server.connect(transport).catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Erro fatal ao iniciar MCP Server: ${msg}\n`);
  process.exit(1);
});
