export const CATEGORIES = ['AI 开发', '职业机会', '科研技术', '活动资讯', '学校与资助'];
export const KINDS = ['site', 'rss', 'github', 'social', 'manual'];

const ai = ['Codex', 'Reset', 'Usage Limit', 'Credits', 'API', 'Model', 'Release'];
const career = [
  'Robotics',
  'Embodied AI',
  'VLA',
  'Mechatronics',
  'AI',
  'Semiconductor',
  'Materials',
  'R&D',
  'Engineering',
  'Hardware',
  'Hong Kong',
  'Shenzhen',
  'Shanghai',
  'Intern',
];
const school = ['Funding', 'Grant', 'Scholarship', 'Internship', 'Research', 'Deadline', 'DeepTech', 'Entrepreneurship'];

// [name, url, kind, categoryIndex, intervalMinutes, keywords, enabledByDefault, notifyByDefault]
export const DEFAULT_SOURCES = [
  ['Tibo · Codex 团队', 'https://x.com/thsottiaux', 'social', 0, 360, ai, false, false],
  ['OpenAI Codex 更新日志', 'https://developers.openai.com/codex/changelog/rss.xml', 'rss', 0, 360, ai, true, true],
  ['Codex GitHub Releases', 'https://github.com/openai/codex', 'github', 0, 360, ai, true, true],
  ['Codex 官方额度说明', 'https://help.openai.com/en/articles/20001498-how-resets-work-in-codex', 'site', 0, 360, ai, true, false],
  ['HKPC Careers', 'https://careers.hkpc.org/', 'site', 1, 180, career, true, true],
  ['HKSTP Talent Pool', 'https://talentjobseeker.hkstp.org/', 'site', 1, 180, career, true, true],
  ['HKU CEDARS', 'https://www.cedars.hku.hk/careers/jobs', 'site', 1, 360, career, true, false],
  ['HKPC Events', 'https://www.hkpc.org/en/hkpc-spotlights/events/corporate-events', 'site', 3, 180, ['Robotics', '招聘会', '研讨会', '开放日'], false, false],
  ['Cyberport Events', 'https://www.cyberport.hk/en/news/events/', 'site', 3, 180, ['Robotics', '招聘会', '研讨会', '科研交流'], false, false],
  ['InnoHK', 'https://www.innohk.gov.hk/en/', 'site', 3, 360, ['Robotics', '合作', '研讨会'], true, false],
  ['HKU TEC', 'https://tec.hku.hk/', 'site', 4, 180, school, true, true],
  ['HKU STEM Internship', 'https://www.cedars-cp.hku.hk/stem-internship', 'site', 4, 360, school, true, false],
  ['Imperial Careers', 'https://www.imperial.ac.uk/careers/', 'site', 4, 360, school, true, true],
  ['NVIDIA Isaac Lab Releases', 'https://github.com/isaac-sim/IsaacLab', 'github', 2, 360, ['Isaac Lab', 'Robotics', 'Release'], true, true],
  ['AIR@InnoHK', 'https://www.innohk.gov.hk/en/r-d-centres/air-innohk/', 'site', 2, 1440, ['Robotics', 'Embodied AI'], true, false],
].map(([name, url, kind, category, interval, keywords, enabled, notify]) => ({
  name,
  url,
  kind,
  category: CATEGORIES[category],
  interval,
  keywords,
  notify,
  enabled,
}));
