import * as fs from 'fs';
import * as path from 'path';

import { Global, Injectable, Module, ServiceUnavailableException } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { RequestContext } from '../types/request-context';

/// Which branch this box serves, for the routes that have no caller to ask.
///
/// The tablet on a table and the screen in the kitchen are both inside the
/// cafe and both unauthenticated, so neither carries a branch. There is only
/// one answer on a box, and this is the single place that works it out —
/// having two copies of the rule is how a tablet and a kitchen screen end up
/// serving different branches out of the same database.
///
/// `findFirst` with no order was fine while a database held one branch and
/// silently wrong once it held more: Postgres is free to return any row. Name
/// the branch instead, and say so plainly when there is nothing to name.
@Injectable()
export class LocalBranchService {
  constructor(private readonly prisma: PrismaService) {}

  /// A context with the branch filled in and nobody behind it. `userId` is
  /// empty on purpose: there is no person here, and anything that records who
  /// did something has to treat that as "nobody" rather than write it down.
  async context(): Promise<RequestContext> {
    // A box provisioned through the app keeps its branch in sync-config.json,
    // which overrides env — the same precedence the sync client and auth use.
    // Without this, provisioning to a new branch would leave the public menu
    // pointed at whatever branch shipped in env.
    const configured =
      this.provisionedBranchId() ?? process.env.LOCAL_BRANCH_ID ?? process.env.SYNC_BRANCH_ID;

    if (configured) {
      const branch = await this.prisma.branch.findUnique({ where: { id: configured } });
      if (!branch) {
        throw new ServiceUnavailableException(
          `LOCAL_BRANCH_ID ${configured} is not a branch in this database`,
        );
      }
      return { userId: '', tenantId: branch.tenantId, branchId: branch.id, roleId: '' };
    }

    // Unset is the normal case for a single-branch till: there is only one
    // answer, so take it. Two would be a guess, and a wrong guess here looks
    // like an empty menu rather than an error.
    const branches = await this.prisma.branch.findMany({ take: 2, orderBy: { id: 'asc' } });
    if (branches.length === 0) {
      throw new ServiceUnavailableException('This install has no branch yet');
    }
    if (branches.length > 1) {
      throw new ServiceUnavailableException(
        'This database holds several branches — set LOCAL_BRANCH_ID to the one this install serves',
      );
    }
    const [branch] = branches;
    return { userId: '', tenantId: branch.tenantId, branchId: branch.id, roleId: '' };
  }

  /// The branch a box was provisioned for through the app (sync-config.json),
  /// or null if it runs on env alone. Same source the sync client and
  /// AuthService use, so all three agree on which branch this install serves.
  private provisionedBranchId(): string | null {
    try {
      const p = process.env.SYNC_CONFIG_PATH || path.join(process.cwd(), 'sync-config.json');
      const c = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (c.branchId) return String(c.branchId);
    } catch {
      // no provisioned config
    }
    return null;
  }
}

@Global()
@Module({
  providers: [LocalBranchService],
  exports: [LocalBranchService],
})
export class LocalBranchModule {}
